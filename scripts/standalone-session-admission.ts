import { approveOnce, recoverPermissionIntent } from "./standalone-session-permission"
import { lstat } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import { ConversationUsage } from "../src/conversation/usage"
import { ConversationStore, type ConversationState } from "../src/state"
import { ConversationAdmissions, type ConversationAdmissionsOptions } from "../src/conversation/admissions"
import { ConversationBudgetReservations } from "../src/conversation/budget-reservations"
import type { ConversationDeliveryControls, DeliveryControlResult } from "../src/conversation/delivery-controls"
import { ConversationMessagePipeline } from "../src/conversation/message-pipeline"
import { type MessageRequest } from "../src/conversation/requests"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import {
  AdmissionStore, cancelWaiting, providerDispatch, type StandaloneProviderDispatch, OBSERVE_RETRY_MS, prepareObservation, prepareReservedDispatch,
  recoverObservation, retryAdmission, unresolvedDispatch, type ReservedDispatch,
} from "./standalone-session-recovery"
import { standaloneSessionJobs, type StandaloneSessionWake } from "./standalone-session-jobs"
import type { CheckpointRetryBinding, CheckpointRetryControl } from "./standalone-checkpoint-binding"
import type { IdleProbe, IdleProbeBinding } from "./standalone-idle-binding"
import { idleProbeHost } from "./standalone-idle-probe"
import type { LeaseWakeBinding, LeaseWakeControl } from "./standalone-lease-binding"
import { standaloneLeaseRenewal } from "./standalone-lease-renewal"
import { checkpointRetryHost } from "./standalone-checkpoint-retry"
import { sessionWakeLoop } from "./standalone-session-wake-scheduler"
import { nativeResultInput, validToolCall, type StandaloneToolCall } from "./standalone-session-routes"
import { openAdmissionStorage } from "./standalone-disposable-fence"
import { createNativeStoragePorts } from "./standalone-native-storage"
import type { HarnessSettings } from "../src/settings"
import { SESSION_OWNER_KEY, isEmbeddedSessionOwnerMetadata, verifySessionOwner } from "../src/conversation/session-owner"
import { dispatchedWorkspaceOperation } from "../src/conversation/workspace-file-tools"
import type { ConversationEvent } from "../src/events"
import { queueCapacity } from "../src/queue"
import type { TurnRecord } from "../src/turns"
import type { makeClient } from "../src/opencode"
import {
  createSettingsActivation, fenceSettingsRequest, type StandaloneSettingsActivation,
} from "./standalone-settings-authority"
import { createStandaloneSessionObserver } from "./standalone-session-observer"
import { createStandaloneNativeLifecycle, type PodmanAuthorization } from "./standalone-native-lifecycle"
import { boundWorkspaceTransaction, createStandaloneWorkspaceOwnershipGate } from "./standalone-workspace-ownership"
import type { OperatorNativeCheckGrants } from "../src/conversation/native-check-grants"
import { OperatorNativeCheckGrants as NativeGrantStore } from "../src/conversation/native-check-grants"
import { TurnNativeWriter } from "../src/conversation/turn-native-writer"
import type { StowNativeWriterHost } from "../src/conversation/stow-native-writer"
import { NativeExecutionUsage } from "../src/conversation/native-execution-usage"
import type { StowNativeWriterStorage } from "../src/conversation/stow-native-writer"
import type { SettingsHandle } from "../src/vault"
import type { AdmissionRecovery } from "../src/recovery"
import type { EmbeddedWorkspaceCheckSource, WorkspaceCheckTurnOwner } from "../src/conversation/workspace-check-source"
import { parseWorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { matchesWorkspaceCheckTurnOwner } from "../src/conversation/workspace-checks"
import { parseNativeCheckGrant } from "../src/conversation/requests"
import { CHECK_UUID } from "../src/workspace-check-dispatch"

export interface StandaloneOpenCodeAdmissionPort {
  createSession(input: { directory: string; title: string }): Promise<{ id: string }>
  getSession(sessionID: string): Promise<{ id: string }>
  context(sessionID: string, options?: { signal: AbortSignal }): Promise<unknown[]>
  /** Must submit with the stable OpenCode user-message id `msg_${operationID}`. */
  prompt(sessionID: string, text: string, input: { delivery: "queue"; id: string }): Promise<unknown>
}

export interface StandaloneSessionAdmissionOptions {
  /** Dedicated private directory for this conversation's SQLite state. */
  stateDirectory: string
  hostStorage?: object
  /** One trusted ID scopes both local state and Settings reservation ownership. */
  conversationID: string
  workspaceDirectory: string
  openCode: StandaloneOpenCodeAdmissionPort
  settings: SettingsHandle
  /** Real SDK access and workspace verification are optional; without them observe() is unsupported. */
  observation?: {
    client(): ReturnType<typeof makeClient>
    verifyWorkspace(state: ConversationState): Promise<boolean>
  }
  beforeDispatch(): Promise<void>
  recovery: AdmissionRecovery & {
    providerRepairPending(): Promise<boolean>
    workspacePending(): Promise<boolean>
    upgradePending(): Promise<boolean>
  }
  delivery: {
    event(event: ConversationEvent): Promise<void>
    count(name: string): Promise<void>
    waitUntil(promise: Promise<unknown>): void
  }
  queueLimit?: number
  idleProbe?: IdleProbeBinding
  leaseRenewal?: LeaseWakeBinding
  checkpointRetry?: CheckpointRetryBinding
  /** Trusted host only: current verified Stow identity and immutable authorized plan. */
  authorizePodman?: PodmanAuthorization
  /** Opt-in local native writer; no native authority exists unless the trusted host supplies both components. */
  nativeWriter?: {
    source: EmbeddedWorkspaceCheckSource
    createHost(storage: StowNativeWriterStorage): StowNativeWriterHost
    config(): { imageID: string; timeoutMs: number }
    usage?: Pick<NativeExecutionUsage, "record">
    collect(host: StowNativeWriterHost, requestID: string): void
    afterWait?(requestID: string, result: unknown): Promise<void> | void
  }
}

export interface StandaloneToolOwner {
  operationID: string
  reservationID: string
  sessionID: string
  turnID: string
}

export interface StandaloneSessionAdmission {
  /** Synchronous lifetime check for this activation, including automatic startup retirement. */
  isLive(): boolean
  scheduleIdleProbe(at: number): IdleProbe
  leaseRenewal(): LeaseWakeControl
  checkpointRetry(): CheckpointRetryControl
  providerDispatch(): StandaloneProviderDispatch | undefined
  /** Handles only ordinary HTTP queue messages. All other capabilities are refused before writes. */
  message(input: unknown): Promise<Response>
  /** Never claims an unowned store or admits a missing request. */
  replay(input: unknown): Promise<Response>
  cancel: ConversationDeliveryControls["cancel"]
  approveOnce(id: string): Promise<Response>
  /** Authorizes only tool calls inside the assistant response to the active dispatched prompt. */
  activeToolOwner(call: unknown): Promise<StandaloneToolOwner | undefined>
  recordNativeCreate: ReturnType<typeof createStandaloneNativeLifecycle>["recordNativeCreate"]
  discoverNativeCreate: ReturnType<typeof createStandaloneNativeLifecycle>["discoverNativeCreate"]
  /** Serialize an authorized native start against terminal settlement. */
  startNativeWriter(input: { revisionID: string; call: unknown }): Promise<unknown>
  waitNativeWriter(input: { requestID: string; sessionID: string; call: unknown; inspect?: true }): Promise<unknown>
  /** Reconcile and settle the currently persisted dispatched turn. */
  observe(): Promise<boolean>
  /** Run the earliest due durable wake, if any. The host calls this on a timer. */
  wakeOnce(): Promise<boolean>
  /** The no-client sweep started when this authorized conversation opened. */
  readonly startup: Promise<boolean>
  /** Stop the wake timer and wait for an in-flight wake; reopening starts it again. */
  suspendWakes(): Promise<void>
  status(): Promise<{ phase: ConversationState["phase"]; sessionID?: string; turnID?: string; queuedCount: number; dispatch?: ReturnType<typeof unresolvedDispatch> | { outcome: "unknown"; operationID: string; action: "verify-reservation" } }>
  close(): Promise<void>
}

type NativeWriterConfig = NonNullable<StandaloneSessionAdmissionOptions["nativeWriter"]>
type NativeJobs = { grants: OperatorNativeCheckGrants; writer: TurnNativeWriter; host: StowNativeWriterHost }

async function hasNativeRecoveryBlocker(options: StandaloneSessionAdmissionOptions): Promise<boolean> {
  const { recovery } = options
  return recovery.active() || recovery.pumping() || await recovery.pendingUpgrade() ||
    await recovery.pendingMaintenance?.() || await recovery.workspacePending() || recovery.providerRepairPending()
}

async function assertNativeTurnOwner(options: StandaloneSessionAdmissionOptions, store: ConversationStore,
  owner: WorkspaceCheckTurnOwner, expectedBinding?: unknown): Promise<void> {
  const state = await store.get()
  let binding
  try { binding = parseWorkspaceRepositoryReceipt(state.workspaceRepository) }
  catch { throw new Error("WORKSPACE_CHECK_TURN_AUTHORITY_CONFLICT") }
  if ((expectedBinding !== undefined && JSON.stringify(binding) !== JSON.stringify(expectedBinding)) ||
    !matchesWorkspaceCheckTurnOwner(state, owner, binding) || await hasNativeRecoveryBlocker(options)) {
    throw new Error("WORKSPACE_CHECK_TURN_AUTHORITY_CONFLICT")
  }
}

async function resumeNativeJob(input: { current: ConversationState; grants: OperatorNativeCheckGrants; writer: TurnNativeWriter;
  host: StowNativeWriterHost; config: NativeWriterConfig }): Promise<void> {
  const { current, grants, writer, host, config } = input
  const reservation = current.budgetReservation
  if (current.phase !== "running" || !current.turnID || !current.sessionID || !reservation?.reservationID) return
  const requestID = await grants.pinnedRequestID(current.turnID)
  if (requestID && await writer.hasUnresolvedJob(requestID, { turnID: current.turnID, sessionID: current.sessionID,
    operationID: reservation.reservationID })) config.collect(host, requestID)
}

async function createNativeJobs(input: { options: StandaloneSessionAdmissionOptions;
  nativeStorage: StowNativeWriterStorage & ConversationTransactionStorage; store: ConversationStore; usage: NativeExecutionUsage;
  admission: <T>(task: () => Promise<T>) => Promise<T> }): Promise<NativeJobs | undefined> {
  const { options, nativeStorage, store, usage, admission } = input
  const config = options.nativeWriter
  if (!config) return undefined
  const checks = { assertTurnOwner: (owner: WorkspaceCheckTurnOwner, binding?: unknown) => assertNativeTurnOwner(options, store, owner, binding) }
  const grants = new NativeGrantStore({ conversationID: options.conversationID, storage: nativeStorage, store,
    checks, source: config.source, writeAvailable: true })
  const host = config.createHost(nativeStorage)
  const writer = new TurnNativeWriter({ storage: nativeStorage, store, source: config.source, host, config: config.config,
    usage: config.usage ?? usage, grants, admission })
  host.connect(writer)
  const nativeJobs = { grants, writer, host }
  await resumeNativeJob({ current: await store.get(), grants, writer, host, config })
  return nativeJobs
}

const ALLOWED_MESSAGE_FIELDS = new Set(["text", "idempotencyKey", "delivery", "transport", "nativeCheckGrant"])
const MESSAGE_KEY = /^[A-Za-z0-9:_-]{1,128}$/

export class StandaloneCapabilityUnsupportedError extends Error {
  constructor(capability: string) {
    super(`Standalone capability is unsupported: ${capability}`)
    this.name = "StandaloneCapabilityUnsupportedError"
  }
}

function badRequest(error: string, status = 400): Response {
  return Response.json({ ok: false, error }, { status })
}

function ordinaryHttpMessage(value: unknown): MessageRequest | Response {
  if (!record(value)) return badRequest("message must be an object")
  const input = value
  const capability = unsupportedMessageCapability(input)
  if (capability) return badRequest(capability)
  if (typeof input.text !== "string" || !input.text.trim()) return badRequest("empty message")
  if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== "string" || !MESSAGE_KEY.test(input.idempotencyKey))) {
    return badRequest("invalid idempotencyKey")
  }
  return {
    text: input.text,
    delivery: "queue",
    transport: "http",
    ...(typeof input.idempotencyKey === "string" ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.nativeCheckGrant !== undefined ? { nativeCheckGrant: parseNativeCheckGrant(input.nativeCheckGrant) } : {}),
  }
}

function unsupportedMessageCapability(input: Record<string, unknown>): string | undefined {
  if (Object.keys(input).some(key => !ALLOWED_MESSAGE_FIELDS.has(key))) return "unsupported message capability"
  if (input.delivery !== undefined && input.delivery !== "queue") return "only queued HTTP messages are supported"
  if (input.transport !== undefined && input.transport !== "http") return "only HTTP transport is supported"
  if (input.nativeCheckGrant !== undefined && !parseNativeCheckGrant(input.nativeCheckGrant)) return "invalid native check grant"
  return undefined
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function activeAssistantMessage(messages: unknown[], baselineID: string | undefined, userMessageID: string, assistantID: string): boolean {
  let baselineIndex = -1
  if (baselineID) baselineIndex = messages.findIndex(message => record(message) && message.id === baselineID && message.type === "assistant")
  if (baselineID && baselineIndex < 0) return false
  const userIndex = messages.findIndex((message, index) => index > baselineIndex && record(message) && message.id === userMessageID && message.type === "user")
  if (userIndex < 0) return false
  const nextUserIndex = messages.findIndex((message, index) => index > userIndex && record(message) && message.type === "user")
  const end = nextUserIndex < 0 ? messages.length : nextUserIndex
  return messages.slice(userIndex + 1, end).some(message => record(message) && message.type === "assistant" && message.id === assistantID)
}

function nativeResultRequest(value: unknown) {
  const input = nativeResultInput(value)
  if (!input || !CHECK_UUID.test(input.requestID)) throw new StandaloneCapabilityUnsupportedError("native-writer")
  return input
}

function nativeStartInput(value: unknown): { revisionID: string; call: StandaloneToolCall } | undefined {
  if (!record(value) || Object.keys(value).sort().join(",") !== "call,revisionID" ||
    typeof value.revisionID !== "string" || !CHECK_UUID.test(value.revisionID)) return undefined
  return validToolCall(value.call) ? { revisionID: value.revisionID, call: value.call } : undefined
}

function activeDispatchedOwner(state: ConversationState, sessionID: string,
  reservationID: string | undefined, turn: TurnRecord | undefined): boolean {
  if (!state.turnID || state.sessionID !== sessionID) return false
  return activePhase(state.phase) && matchesReservation(state.budgetReservation, reservationID) &&
    matchesActiveTurn(turn, state.turnID, sessionID, reservationID)
}

function activePhase(phase: ConversationState["phase"]): boolean {
  return phase === "admitting" || phase === "running"
}

function matchesReservation(reservation: ConversationState["budgetReservation"], reservationID: string | undefined): boolean {
  return Boolean(reservationID && reservation?.reservationID === reservationID && reservation.dispatched && reservation.date)
}

function matchesActiveTurn(turn: TurnRecord | undefined, turnID: string, sessionID: string, reservationID: string | undefined): boolean {
  if (!turn || !reservationID || turn.id !== turnID || turn.reservationID !== reservationID || turn.sessionID !== sessionID) return false
  return turn.state === "dispatched" || turn.state === "running"
}

interface ActiveOwnerSnapshot {
  state: ConversationState
  operationID: string
  reservationID: string
}

async function activeOwnerSnapshot(
  storage: ConversationTransactionStorage,
  store: ConversationStore,
  identity: { sessionID: string; messageID: string; callID: string },
): Promise<ActiveOwnerSnapshot | undefined> {
  if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await storage.get(SESSION_OWNER_KEY))) return undefined
  const state = await store.get()
  const reservationID = state.budgetReservation?.reservationID
  const turn = state.turns?.find(candidate => candidate.id === state.turnID)
  if (turn?.cancellation?.requested || !activeDispatchedOwner(state, identity.sessionID, reservationID, turn) || !reservationID) return undefined
  return { state, operationID: dispatchedWorkspaceOperation(state, identity), reservationID }
}

function sameActiveOwner(left: ActiveOwnerSnapshot, right: ActiveOwnerSnapshot): boolean {
  return left.state.turnID === right.state.turnID && left.state.sessionID === right.state.sessionID &&
    left.state.turnBaseline === right.state.turnBaseline && left.reservationID === right.reservationID
}

async function lookupActiveToolOwner(
  storage: ConversationTransactionStorage,
  store: ConversationStore,
  openCode: StandaloneOpenCodeAdmissionPort,
  identity: unknown,
): Promise<StandaloneToolOwner | undefined> {
  if (!validToolCall(identity)) return undefined
  try {
    const before = await activeOwnerSnapshot(storage, store, identity)
    if (!before) return undefined
    const messages = await openCode.context(identity.sessionID)
    if (!Array.isArray(messages) || !activeAssistantMessage(messages, before.state.turnBaseline,
      `msg_${before.reservationID}`, identity.messageID)) return undefined
    const after = await activeOwnerSnapshot(storage, store, identity)
    if (!after || !sameActiveOwner(before, after)) return undefined
    const turnID = after.state.turnID
    if (!turnID) return undefined
    return { operationID: after.operationID, reservationID: after.reservationID, sessionID: identity.sessionID, turnID }
  } catch { return undefined }
}

function hasDispatchedObservationOwner(state: ConversationState): boolean {
  const reservationID = state.budgetReservation?.reservationID
  if (!state.turnID || !state.sessionID || !reservationID) return false
  if (state.phase !== "running" && state.phase !== "settling") return false
  if (!matchesReservation(state.budgetReservation, reservationID)) return false
  const turn = state.turns?.find(candidate => candidate.id === state.turnID)
  return matchesActiveTurn(turn, state.turnID, state.sessionID, reservationID)
}

async function hasPersistedObservationOwner(storage: ConversationTransactionStorage, store: ConversationStore): Promise<boolean> {
  const marker = await storage.get(SESSION_OWNER_KEY)
  if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, marker)) return false
  return hasDispatchedObservationOwner(await store.get())
}

type Activation = {
  bindings: StandaloneSessionAdmissionOptions
  ready: Promise<StandaloneSessionAdmission>
  closing?: Promise<void>
}

// One process-local owner for the physical SQLite directory and trusted key.
// Callers share this host's lifetime; close retires it for every caller.
const activations = new Map<string, Activation>()

function sameBindings(a: StandaloneSessionAdmissionOptions, b: StandaloneSessionAdmissionOptions) {
  return (["hostStorage", "idleProbe", "leaseRenewal", "checkpointRetry", "workspaceDirectory", "openCode", "settings", "observation", "beforeDispatch",
    "recovery", "delivery", "queueLimit", "nativeWriter", "authorizePodman"] as const).every(key => a[key] === b[key])
}

export async function openStandaloneSessionAdmission(
  options: StandaloneSessionAdmissionOptions,
): Promise<StandaloneSessionAdmission> {
  if (!options.conversationID || options.conversationID.length > 256) throw new TypeError("Invalid standalone conversation ID")
  if (!isAbsolute(options.workspaceDirectory)) throw new TypeError("OpenCode workspace directory must be absolute")
  if (!isAbsolute(options.stateDirectory)) throw new TypeError("Standalone ledger state directory must be absolute")
  const bindings = { ...options }
  const directory = await lstat(resolve(bindings.stateDirectory), { bigint: true })
  const key = `${directory.dev}:${directory.ino}:${bindings.conversationID}`
  const active = activations.get(key)
  if (active?.closing) {
    await active.closing
    return openStandaloneSessionAdmission(bindings)
  }
  if (active) {
    if (!sameBindings(active.bindings, bindings)) throw new Error("Standalone conversation already has different host bindings")
    return active.ready
  }

  const ready: Promise<StandaloneSessionAdmission> = activate(bindings).then(host => {
    const close = () => activation.closing ??= host.close().finally(() => activations.delete(key))
    // A failed initial sweep cannot leave a timer and owner behind.
    void host.startup.catch(close).catch(() => {})
    return { ...host, close }
  }, error => {
    activations.delete(key)
    throw error
  })
  const activation: Activation = { bindings, ready }
  activations.set(key, activation)
  return ready
}

interface SessionActivationState { closed: boolean }

async function activate(options: StandaloneSessionAdmissionOptions) {
  const handle = await openAdmissionStorage(options.stateDirectory, options.conversationID, options.hostStorage)
  const state: SessionActivationState = { closed: false }
  const activation = createSettingsActivation(options.conversationID, () => !state.closed)
  try {
    await recoverPermissionIntent(handle)
    return await createSessionHost(options, handle, state, activation)
  } catch (error) {
    activation.retire()
    await handle.close().catch(() => {})
    throw error
  }
}

async function createSessionHost(
  options: StandaloneSessionAdmissionOptions,
  handle: Awaited<ReturnType<typeof openAdmissionStorage>>,
  state: SessionActivationState,
  activation: StandaloneSettingsActivation,
): Promise<StandaloneSessionAdmission> {
  const { storage, nativeStorage, nativeExecutionUsage } = createNativeStoragePorts(handle)
  const store = new AdmissionStore(storage)
  // A remote read may resume after retirement. Check this activation at
  // dispatch, without an await between the check and the Settings call.
  // A sent request may commit after retirement. Only the current owner can
  // reconcile that effect; don't advance a retired reader on its late reply.
  const fence = handle.fence
  const ownership = createStandaloneWorkspaceOwnershipGate({
    get fence() { return handle.fence },
    transaction: (run, current, expectedFence) => handle.transaction(tx => run(tx), current, expectedFence),
  }, { closed: () => state.closed, disconnect: () => { state.closed = true } })
  const settings: SettingsHandle = {
    async fetch(input, init) {
      if (state.closed) throw new Error("Standalone conversation is closed")
      const fenced = fenceSettingsRequest(input, init, fence, activation.token)
      const response = await options.settings.fetch(fenced.input, fenced.init)
      if (state.closed) throw new Error("Standalone Settings owner retired")
      return response
    },
  }
  const deliver = async (event: ConversationEvent) => { if (!state.closed) await options.delivery.event(event) }
  const count = async (name: string) => { if (!state.closed) await options.delivery.count(name) }
  const provider = providerDispatch(options.conversationID, fence.generation, () => !state.closed,
    (read, active) => handle.transaction(read, active, fence))
  const prompt: ConversationAdmissionsOptions["prompt"] = async (...[sessionID, text, operationID, , date]) => {
    if (state.closed) throw new Error("Standalone conversation is closed")
    provider.issued(sessionID, operationID, date, text)
    await options.openCode.prompt(sessionID, text, { delivery: "queue", id: `msg_${operationID}` })
    if (state.closed) throw new Error("Standalone prompt owner retired")
  }
  let nativeJobs: NativeJobs | undefined
  const nativeLifecycle = createStandaloneNativeLifecycle({ store, storage, bound: boundWorkspaceTransaction(handle), authorizePodman: options.authorizePodman,
    current: () => !state.closed, pendingNativeJob: async owner => {
    const jobs = nativeJobs
    if (!jobs) return false
    const requestID = await jobs.grants.pinnedRequestID(owner.turnID)
    return requestID ? jobs.writer.hasUnresolvedJob(requestID, owner) : false
  } })
  const jobs = standaloneSessionJobs
  const sessionJobs = standaloneSessionJobs(storage)
  const queueLimit = queueCapacity(options.queueLimit)
  let admissions: ConversationAdmissions

  const sessions: ConversationAdmissionsOptions["session"] = {
    async ensure(text, transport, slack, requestedModel) {
      if (transport !== "http" || slack || requestedModel) throw new Error("unsupported session capability")
      const state = await store.get()
      if (state.sessionID) {
        const existing = await options.openCode.getSession(state.sessionID)
        if (!existing || existing.id !== state.sessionID) throw new Error("persisted OpenCode session is unavailable")
        return state.sessionID
      }
      const created = await options.openCode.createSession({
        directory: options.workspaceDirectory,
        title: text.replace(/\s+/g, " ").slice(0, 80),
      })
      if (!created?.id || created.id.length > 256) throw new Error("OpenCode returned an invalid session ID")
      await store.patch({ sessionID: created.id, transport: "http" })
      return created.id
    },
    async baseline(sessionID) {
      const messages = await options.openCode.context(sessionID)
      if (!Array.isArray(messages)) throw new Error("OpenCode session context is unreadable")
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index]
        if (record(message) && message.type === "assistant" && typeof message.id === "string") return message.id
      }
      return undefined
    },
    async resumeRevision() { throw new Error("workspace revision admission is unsupported") },
  }

  const budgetOptions = {
    conversationID: options.conversationID,
    storage, store, settings: () => settings,
    jobs,
    beforeDispatch: options.beforeDispatch,
  }
  const budgetReservations = new ConversationBudgetReservations(budgetOptions)
  const observer = options.observation ? createStandaloneSessionObserver({
    conversationID: options.conversationID,
    storage, store, settings,
    client: options.observation.client,
    verifyWorkspace: options.observation.verifyWorkspace,
    guards: {
      recovering: () => options.recovery.active(),
      hasPendingUpgrade: () => options.recovery.pendingUpgrade(),
    },
    releaseBudgetReservation: reservation => budgetReservations.release(reservation),
    event: deliver,
    count,
    waitUntil: promise => options.delivery.waitUntil(promise),
    ...(options.nativeWriter ? { terminalFence: nativeLifecycle.terminalFence } : {}),
  }) : undefined
  const admissionRecovery = {
    active: () => options.recovery.active(),
    pumping: () => options.recovery.pumping(),
    pendingUpgrade: () => options.recovery.pendingUpgrade(),
    pendingMaintenance: () => options.recovery.pendingMaintenance?.() ?? Promise.resolve(false),
  }
  admissions = new ConversationAdmissions({
    conversationID: options.conversationID,
    queueLimit,
    storage,
    store,
    budgetReservations,
    session: sessions,
    verifyRevision: async () => { throw new Error("workspace revision admission is unsupported") },
    recovery: admissionRecovery,
    jobs,
    prompt,
    settings: async () => ({ streaming: false } as Pick<HarnessSettings, "streaming">),
    delivery: {
      event: deliver,
      postChunked: async () => { throw new Error("Slack delivery is unsupported") },
      count,
    },
    startStream: async () => {},
    waitUntil: options.delivery.waitUntil,
  })
  nativeJobs = await createNativeJobs({ options, nativeStorage, store, usage: nativeExecutionUsage,
    admission: task => admissions.withLock(task) })

  const deliveryControls: Pick<ConversationDeliveryControls, "lookupControl" | "steer" | "stop"> = {
    async lookupControl(): Promise<DeliveryControlResult | undefined> {
      // Standalone has no control receipt store; keyed queue submissions still
      // proceed to the pipeline's durable turn-key lookup.
      return undefined
    },
    async steer(): Promise<DeliveryControlResult> {
      return { ok: false, status: 409, error: "steering is unsupported", delivery: "steer" }
    },
    async stop(): Promise<DeliveryControlResult> {
      return { ok: false, status: 409, error: "interrupt is unsupported", delivery: "interrupt" }
    },
  }
  const pipeline = new ConversationMessagePipeline({
    store,
    admissions,
    deliveryControls,
    sessions,
    recovery: {
      providerRepairPending: options.recovery.providerRepairPending,
      workspacePending: options.recovery.workspacePending,
      upgradePending: options.recovery.upgradePending,
    },
    budget: {
      acquire: () => budgetReservations.acquire(),
      dispatch: (reservation, baseline) => budgetReservations.markDispatched(reservation, baseline),
    },
    prompt,
    deliver,
    count,
    settings: async () => ({ streaming: false } as Pick<HarnessSettings, "streaming">),
    startStream: () => {},
    ...(nativeJobs ? { nativeCheckGrants: nativeJobs.grants } : {}),
  })
  const observe = async (): Promise<boolean> => {
    if (!observer) throw new StandaloneCapabilityUnsupportedError("turn-observation")
    if (admissions.active || options.recovery.pumping()) return false
    if (!await hasPersistedObservationOwner(storage, store)) return false
    // Startup observation can precede the first message after workspace replacement.
    if (await (await ownership.acquire()).status() !== "active" || state.closed) return false
    return observer.pumpOnce()
  }
  // A due wake is durable; the timer only decides when to look. A pump that
  // makes no progress leaves the wake in place at the poll cadence instead of
  // spinning, and a pump that settles consumes it.
  const observationWake = async (due: StandaloneSessionWake): Promise<boolean> => {
    if (!observer) return false
    if (admissions.active) return false
    if (due.kind === "recovery:wake") return recoverObservation(storage, due)
    const decision = await prepareObservation(storage, due, (id, signal) => options.openCode.context(id, { signal }), shutdown.signal)
    if (decision !== "observe") return decision !== "stale"
    if (!await hasPersistedObservationOwner(storage, store)) {
      await sessionJobs.acknowledge(due.kind, due.token)
      return false
    }
    const progressed = await observe()
    if (progressed) await sessionJobs.acknowledge(due.kind, due.token)
    else await storage.transaction(async tx => {
      const jobs = standaloneSessionJobs(tx)
      if (await jobs.acknowledge(due.kind, due.token)) {
        await jobs.schedule(due.kind, Date.now() + OBSERVE_RETRY_MS, due.payload)
      }
    })
    return progressed
  }
  const usage = new ConversationUsage({
    conversationID: options.conversationID, store, settings,
    async withClient() { throw new Error("Reservation recovery is ledger-only") },
  })
  async function reservedDispatchBlocked() {
    return state.closed || shutdown.signal.aborted || hasNativeRecoveryBlocker(options)
  }
  async function resumeReserved(dispatch: ReservedDispatch) {
    if (await reservedDispatchBlocked()) return false
    const { claim } = dispatch
    const budget = new ConversationBudgetReservations({
      ...budgetOptions, storage: dispatch.guarded,
      async beforeDispatch() {
        await options.beforeDispatch()
        if (!await dispatch.confirmed(usage) || await reservedDispatchBlocked()) throw new Error("Reservation not confirmed")
      },
    })
    try {
      const { sessionID } = claim
      if ((await options.openCode.getSession(sessionID)).id !== sessionID) return false
      const baseline = await sessions.baseline(sessionID)
      if (!await budget.markDispatched(claim.hold, baseline, { queueID: claim.head.id })) return false
      await prompt(sessionID, claim.head.text, claim.hold.reservationID, "http", claim.hold.date)
    } catch {
      // Before the marker, keep the retry. After it, only observation may reconcile.
      return false
    }
    return !state.closed && dispatch.accepted()
  }
  let nextLookup = 0
  async function admissionWake(due: StandaloneSessionWake) {
    const dispatch = await prepareReservedDispatch(storage, due)
    if (dispatch === undefined) return retryAdmission(storage, due, () => admissions.drainQueue())
    if (!dispatch || Date.now() < nextLookup) return false
    nextLookup = Date.now() + 5_000
    return resumeReserved(dispatch)
  }
  if (options.leaseRenewal && options.leaseRenewal.conversationID !== options.conversationID) throw new Error("Lease binding scope mismatch")
  const lease = options.leaseRenewal && standaloneLeaseRenewal(handle, { ...options.leaseRenewal, activation })
  const enabled = [
    ...(lease ? ["lease:renew" as const] : []),
    ...(options.checkpointRetry ? ["checkpoint:retry" as const] : []),
  ]
  const checkpoint = options.checkpointRetry && checkpointRetryHost({
    handle, ownership, conversationID: options.conversationID, current: () => !state.closed,
    blocked: reservedDispatchBlocked, lock: task => admissions.withLock(task),
    arm: () => { void scanWakes("sweep").catch(() => {}) },
  }, options.checkpointRetry)
  const dispatchWake = async (due: StandaloneSessionWake): Promise<boolean> => {
    if (due.kind === "lease:renew") return lease ? admissions.withLock(() => lease.dispatch(due)) : false
    if (due.kind === "checkpoint:retry") return checkpoint ? checkpoint.dispatch(due) : false
    if (due.kind === "admission:retry") return admissionWake(due)
    // A dispatched turn's recovery wake asks for the same reconciliation as
    // observation; standalone has no separate stale-admission recovery yet.
    if (due.kind !== "turn:observe" && due.kind !== "recovery:wake") return false
    return observationWake(due)
  }
  const shutdown = new AbortController()
  const idle = idleProbeHost({
    handle, signal: shutdown.signal, usage, blocked: reservedDispatchBlocked, lock: task => admissions.withLock(task),
  }, options.idleProbe)
  const { wakeOnce, startup, suspendWakes, stopWakes, scanWakes } = sessionWakeLoop(
    storage, dispatchWake, shutdown, { state, observer: Boolean(observer), enabled },
  )
  return {
    isLive: () => !state.closed,
    scheduleIdleProbe(at) {
      if (!idle.schedule) throw new StandaloneCapabilityUnsupportedError("idle observation")
      return idle.schedule(at)
    },
    leaseRenewal() {
      if (!lease) throw new StandaloneCapabilityUnsupportedError("lease:renew")
      return {
        ...lease.control,
        async schedule(at) {
          const result = await admissions.withLock(() => lease.control.schedule(at))
          void scanWakes("sweep").catch(() => {})
          return result
        },
        cancel: () => admissions.withLock(lease.control.cancel),
      }
    },
    checkpointRetry() {
      if (!checkpoint) throw new StandaloneCapabilityUnsupportedError("checkpoint:retry")
      return checkpoint.control
    },
    providerDispatch: provider.current,
    recordNativeCreate: nativeLifecycle.recordNativeCreate,
    discoverNativeCreate: nativeLifecycle.discoverNativeCreate,
    approveOnce: id => admissions.withLock(() => approveOnce(handle, options, id, { active: () => !state.closed, blocked: reservedDispatchBlocked })),
    cancel: id => admissions.withLock(() => handle.transaction(tx => cancelWaiting(tx, id), () => !state.closed, fence))
      .finally(() => { if (!state.closed) void scanWakes("sweep").catch(() => {}) }),
    async replay(input) {
      if (state.closed || !isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await storage.get(SESSION_OWNER_KEY))) {
        return badRequest("conversation unavailable", 404)
      }
      const parsed = ordinaryHttpMessage(input)
      if (parsed instanceof Response) return parsed
      const response = await pipeline.replay(parsed)
      if (!observer) void scanWakes("once").catch(() => {})
      return response
    },
    async message(input) {
      idle.invalidate()
      if (state.closed) return badRequest("standalone conversation is closed", 503)
      const parsed = ordinaryHttpMessage(input)
      if (parsed instanceof Response) return parsed
      if (parsed.nativeCheckGrant !== undefined &&
        (typeof parsed.nativeCheckGrant === "string" || !nativeJobs)) {
        return badRequest("requested native capability is unavailable in this standalone host", 409)
      }
      try {
        await verifySessionOwner(handle, true)
      } catch {
        return badRequest("standalone conversation ownership is unavailable", 409)
      }
      try {
        await ownership.acquire()
        const response = await pipeline.handle(parsed)
        if (!observer) void scanWakes("once").catch(() => {})
        return state.closed ? badRequest("standalone conversation is closed", 503) : response
      } catch { return badRequest("conversation admission is unavailable", 503) }
    },
    async activeToolOwner(call) {
      const owner = await lookupActiveToolOwner(storage, store, options.openCode, call)
      if (owner) await ownership.bind({ sessionID: owner.sessionID, turnID: owner.turnID, operationID: owner.operationID })
      return owner
    },
    async startNativeWriter(input) {
      const jobs = nativeJobs
      const config = options.nativeWriter
      const parsed = nativeStartInput(input)
      if (!jobs || !config || !parsed) throw new StandaloneCapabilityUnsupportedError("native-writer")
      return nativeLifecycle.withFence(async () => {
        const owner = await lookupActiveToolOwner(storage, store, options.openCode, parsed.call)
        if (!owner) throw new Error("native writer has no verified active tool owner")
        const current = await store.get()
        if (current.phase !== "running" || current.turnID !== owner.turnID || current.sessionID !== owner.sessionID ||
          current.budgetReservation?.reservationID !== owner.operationID || !current.budgetReservation.dispatched) {
          throw new Error("native writer owner changed before admission")
        }
        await ownership.bind({ sessionID: owner.sessionID, turnID: owner.turnID, operationID: owner.operationID })
        const result = await jobs.writer.start(parsed.revisionID, parsed.call)
        if (result.status === "queued") config.collect(jobs.host, result.requestID)
        return result
      })
    },
    async waitNativeWriter(input) {
      const jobs = nativeJobs
      const config = options.nativeWriter
      const parsed = nativeResultRequest(input)
      if (!jobs || !config) throw new StandaloneCapabilityUnsupportedError("native-writer")
      const owner = await lookupActiveToolOwner(storage, store, options.openCode, parsed.call)
      if (!owner || owner.sessionID !== parsed.sessionID) throw new Error("native writer result has no verified active tool owner")
      let result: unknown
      if (parsed.inspect) {
        await ownership.assertBound(owner)
        result = await jobs.writer.inspect(parsed.requestID, parsed.sessionID)
        await ownership.assertBound(owner)
      } else {
        await ownership.bind({ sessionID: owner.sessionID, turnID: owner.turnID, operationID: owner.operationID })
        result = await jobs.writer.wait(parsed.requestID, parsed.sessionID)
        await config.afterWait?.(parsed.requestID, result)
      }
      const current = await lookupActiveToolOwner(storage, store, options.openCode, parsed.call)
      if (state.closed || !current || !ownership.sameTurn(current, owner)) throw new Error("Native writer result owner changed")
      return result
    },
    observe,
    wakeOnce,
    startup,
    suspendWakes,
    async status() {
      const { state, dispatch } = await storage.transaction(async tx => {
        const state = await new ConversationStore(tx).get()
        const embedded = isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY))
        const hold = state.budgetReservation
        const pending = !admissions.active && state.phase === "admitting" && hold?.dispatched === false
          ? { outcome: "unknown", operationID: hold.reservationID, action: "verify-reservation" } as const : undefined
        return { state, dispatch: embedded ? unresolvedDispatch(state) ?? pending : undefined }
      })
      return {
        ...(dispatch ? { dispatch } : {}),
        phase: state.phase ?? "idle",
        ...(state.sessionID ? { sessionID: state.sessionID } : {}),
        ...(state.turnID ? { turnID: state.turnID } : {}),
        queuedCount: state.queue?.length ?? 0,
      }
    },
    async close() {
      state.closed = true
      activation.retire()
      stopWakes()
      try {
        // Drain pending workspace lifetime first, then drain queued transactions, not external calls.
        await ownership.dispose()
      } finally {
        // Late callbacks retain only this retired ledger and cannot write to a reopened activation.
        await handle.close()
      }
    },
  }
}
