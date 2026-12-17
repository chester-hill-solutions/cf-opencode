import { lstat } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import { ConversationUsage } from "../src/conversation/usage"
import { sha256Hex } from "../src/settings-usage-ledger"
import { ConversationStore, type ConversationState, type KeyValueStorage } from "../src/state"
import { ConversationAdmissions, type ConversationAdmissionsOptions } from "../src/conversation/admissions"
import { ConversationBudgetReservations } from "../src/conversation/budget-reservations"
import type { ConversationDeliveryControls, DeliveryControlResult } from "../src/conversation/delivery-controls"
import { ConversationMessagePipeline } from "../src/conversation/message-pipeline"
import { type MessageRequest } from "../src/conversation/requests"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { OBSERVE_RETRY_MS, prepareObservation, retryAdmission, unresolvedDispatch } from "./standalone-session-recovery"
import { standaloneSessionJobs, type StandaloneSessionWake } from "./standalone-session-jobs"
import {
  openStandaloneConversationStorage,
} from "./standalone-conversation-storage"
import type { HarnessSettings } from "../src/settings"
import { SESSION_OWNER_KEY, isEmbeddedSessionOwnerMetadata, verifySessionOwner } from "../src/conversation/session-owner"
import { dispatchedWorkspaceOperation } from "../src/conversation/workspace-file-tools"
import type { ConversationEvent } from "../src/events"
import { queueCapacity } from "../src/queue"
import { turnByID, type TurnRecord } from "../src/turns"
import type { makeClient } from "../src/opencode"
import { createStandaloneSessionObserver } from "./standalone-session-observer"
import { createStandaloneNativeLifecycle } from "./standalone-native-lifecycle"
import type { OperatorNativeCheckGrants } from "../src/conversation/native-check-grants"
import { OperatorNativeCheckGrants as NativeGrantStore } from "../src/conversation/native-check-grants"
import { TurnNativeWriter } from "../src/conversation/turn-native-writer"
import type { StowNativeWriterHost } from "../src/conversation/stow-native-writer"
import { NativeExecutionUsage, type NativeExecutionUsageStorage } from "../src/conversation/native-execution-usage"
import type { StowNativeWriterStorage } from "../src/conversation/stow-native-writer"
import type { SettingsHandle } from "../src/vault"
import type { AdmissionRecovery } from "../src/recovery"
import type { EmbeddedWorkspaceCheckSource, WorkspaceCheckTurnOwner } from "../src/conversation/workspace-check-source"
import { parseWorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { matchesWorkspaceCheckTurnOwner } from "../src/conversation/workspace-checks"
import { parseNativeCheckGrant } from "../src/conversation/requests"
import { CHECK_UUID } from "../src/workspace-check-dispatch"

/** Look at the durable wake table at the product poll cadence. */
const WAKE_INTERVAL_MS = 1_000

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
  /** Handles only ordinary HTTP queue messages. All other capabilities are refused before writes. */
  message(input: unknown): Promise<Response>
  /** Authorizes only tool calls inside the assistant response to the active dispatched prompt. */
  activeToolOwner(call: unknown): Promise<StandaloneToolOwner | undefined>
  /** Serialize an authorized native start against terminal settlement. */
  startNativeWriter(input: { revisionID: string; call: unknown }): Promise<unknown>
  waitNativeWriter(input: { requestID: string; sessionID: string; call: unknown }): Promise<unknown>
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

function createNativeStoragePorts(handle: Awaited<ReturnType<typeof openStandaloneConversationStorage>>) {
  const storage: ConversationTransactionStorage = {
    ...handle.storage,
    transaction: callback => handle.transaction(transaction => callback(transaction)),
  }
  const nativeStorage = Object.assign(storage, {
    list: <T = unknown>(options?: { prefix?: string; limit?: number }) => handle.transaction(transaction => transaction.list<T>(options)),
  }) as ConversationTransactionStorage & StowNativeWriterStorage
  const getNativeValue = async <T>(key: string | string[]) => {
    if (Array.isArray(key)) {
      const rows = await Promise.all(key.map(async item => [item, await nativeStorage.get<T>(item)] as const))
      return new Map(rows.filter((row): row is readonly [string, T] => row[1] !== undefined))
    }
    return nativeStorage.get<T>(key)
  }
  const usageStorage = Object.assign({}, nativeStorage, { get: getNativeValue }) as NativeExecutionUsageStorage
  return { storage, nativeStorage, nativeExecutionUsage: new NativeExecutionUsage(usageStorage) }
}

async function hasNativeRecoveryBlocker(options: StandaloneSessionAdmissionOptions): Promise<boolean> {
  if (options.recovery.active() || options.recovery.pumping()) return true
  if (await options.recovery.pendingUpgrade()) return true
  if (await options.recovery.pendingMaintenance?.()) return true
  if (await options.recovery.workspacePending()) return true
  return options.recovery.providerRepairPending()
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
  if (!value || typeof value !== "object" || Array.isArray(value)) return badRequest("message must be an object")
  const input = value as Record<string, unknown>
  const invalid = invalidOrdinaryMessage(input)
  if (invalid) return badRequest(invalid)
  return {
    text: input.text,
    delivery: "queue",
    transport: "http",
    ...(typeof input.idempotencyKey === "string" ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.nativeCheckGrant !== undefined ? { nativeCheckGrant: parseNativeCheckGrant(input.nativeCheckGrant) } : {}),
  }
}

function invalidOrdinaryMessage(input: Record<string, unknown>): string | undefined {
  const capability = unsupportedMessageCapability(input)
  if (capability) return capability
  if (typeof input.text !== "string" || !input.text.trim()) return "empty message"
  if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== "string" || !MESSAGE_KEY.test(input.idempotencyKey))) {
    return "invalid idempotencyKey"
  }
  return undefined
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

function toolIdentity(value: unknown): { sessionID: string; messageID: string; callID: string } | undefined {
  if (!record(value) || Object.keys(value).sort().join(",") !== "callID,messageID,sessionID") return undefined
  const { sessionID, messageID, callID } = value
  const valid = (part: unknown) => typeof part === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(part)
  return valid(sessionID) && valid(messageID) && valid(callID) ? { sessionID, messageID, callID } : undefined
}

function nativeStartInput(value: unknown): { revisionID: string; call: NonNullable<ReturnType<typeof toolIdentity>> } | undefined {
  if (!record(value) || Object.keys(value).sort().join(",") !== "call,revisionID" ||
    typeof value.revisionID !== "string" || !CHECK_UUID.test(value.revisionID)) return undefined
  const call = toolIdentity(value.call)
  return call ? { revisionID: value.revisionID, call } : undefined
}

function nativeWaitInput(value: unknown): { requestID: string; sessionID: string; call: NonNullable<ReturnType<typeof toolIdentity>> } | undefined {
  if (!record(value) || Object.keys(value).sort().join(",") !== "call,requestID,sessionID" ||
    typeof value.requestID !== "string" || !CHECK_UUID.test(value.requestID) || typeof value.sessionID !== "string") return undefined
  const call = toolIdentity(value.call)
  return call ? { requestID: value.requestID, sessionID: value.sessionID, call } : undefined
}

function activeDispatchedOwner(
  state: ConversationState,
  sessionID: string,
  reservationID: string | undefined,
  turn: TurnRecord | undefined,
): boolean {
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
  if (!activeDispatchedOwner(state, identity.sessionID, reservationID, turn) || !reservationID) return undefined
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
  call: unknown,
): Promise<StandaloneToolOwner | undefined> {
  const identity = toolIdentity(call)
  if (!identity) return undefined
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

// A conversation-level hold alone cannot identify the waiting turn. Bind the
// original proposal to its queue snapshot before contacting Settings.
const RESERVED_OWNER = "standalone:reserved-owner"

function supportedHead(head: NonNullable<ConversationState["queue"]>[number]) {
  return head.source === "http" && !head.automation && !head.slack && !head.blocked
}

async function reservedOwner(tx: KeyValueStorage, state: ConversationState, retry: StandaloneSessionWake) {
  const head = state.queue?.[0]
  if (!head?.turnID || !supportedHead(head) || !waitingRetryOwner(state, retry)) return
  const turn = turnByID(state, head.turnID)
  if (!turn || turn.revision || turn.requestedModel) return
  const epoch = await tx.get("conversationJobEpoch")
  return sha256Hex(JSON.stringify([epoch, retry.token, state.sessionID, state.budgetReservation?.reservationID, head, turn]))
}

class AdmissionStore extends ConversationStore {
  constructor(private readonly ledger: ConversationTransactionStorage) { super(ledger) }

  override ensureBudgetReservation(id: string) {
    return this.ledger.transaction(async tx => {
      const store = new ConversationStore(tx)
      const hold = await store.ensureBudgetReservation(id)
      if (hold.reservationID !== id) return hold
      const state = await store.recoveryState()
      if (!queueClaim(state)) return hold
      const retry = (await standaloneSessionJobs(tx).pending()).find(job => job.kind === "admission:retry")
      const owner = retry && await reservedOwner(tx, state, retry)
      if (owner) await tx.put(RESERVED_OWNER, owner)
      return hold
    })
  }
}

function confirmedLocalHold(hold: NonNullable<ConversationState["budgetReservation"]>) {
  return hold.dispatched === false && !!hold.date && !!hold.reservationID
}

function dueHead(state: ConversationState) {
  const head = state.queue?.[0]
  return head && (head.nextAttemptAt ?? 0) <= Date.now() ? head : undefined
}

// undefined: normal admission. false: an interrupted hold without proof.
// Never pass the second case to the normal drain (it could reserve again).
async function reservedClaim(tx: KeyValueStorage, retry: StandaloneSessionWake) {
  const state = await new ConversationStore(tx).recoveryState()
  const hold = state.budgetReservation
  if (!queueClaim(state) || !hold) return
  const head = dueHead(state)
  if (!confirmedLocalHold(hold) || !head || !state.sessionID) return false
  const owner = await reservedOwner(tx, state, retry)
  if (!owner || owner !== await tx.get(RESERVED_OWNER)) return false
  return { owner, head, sessionID: state.sessionID, hold }
}

type ReservedClaim = Exclude<Awaited<ReturnType<typeof reservedClaim>>, boolean | undefined>

async function confirmedHold(usage: ConversationUsage, claim: ReservedClaim) {
  const ledger = await usage.ledger(claim.hold.reservationID).catch(() => undefined)
  if (!ledger || ledger.retirement || ledger.legacyRows.length || ledger.blockers.length || ledger.holds.length !== 1) return false
  const [hold] = ledger.holds
  return hold.kind === "reservation" && !hold.invalidFields && hold.conversationID === ledger.conversationID &&
    hold.reservationID === claim.hold.reservationID && hold.date === claim.hold.date
}

async function receiptFence(tx: KeyValueStorage) {
  const state = await new ConversationStore(tx).recoveryState()
  const observation = (await standaloneSessionJobs(tx).pending()).find(job => job.kind === "turn:observe")
  if (!observation || !state.turnID || state.lifecycleJobsSealed) return
  const turn = turnByID(state, state.turnID)
  if (!turn || turn.cancellation?.requested || !unresolvedDispatch(state)) return
  const epoch = await tx.get("conversationJobEpoch")
  return JSON.stringify([epoch, observation.token, state.budgetReservation, state.sessionID, state.turnBaseline,
    state.runStartedAt, state.closedTurn, state.turnCompletion, state.blocked, turn])
}

async function embeddedOwner(tx: KeyValueStorage) {
  return isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY)) && !await tx.get("lifecycleJobsSealed")
}

function guardedDispatch(storage: ConversationTransactionStorage, retry: StandaloneSessionWake, claim: ReservedClaim) {
  let receipt: string | undefined
  const guarded: ConversationTransactionStorage = {
    ...storage,
    transaction: run => storage.transaction(async tx => {
      const current = await reservedClaim(tx, retry)
      const jobs = standaloneSessionJobs(tx)
      if (!current || current.owner !== claim.owner || !await jobs.current(retry) || !await embeddedOwner(tx)) {
        throw new Error("Reserved queue owner changed")
      }
      const result = await run(tx)
      if (!result) return result
      receipt = await receiptFence(tx)
      if (!receipt) throw new Error("Missing reserved dispatch owner")
      await tx.delete(RESERVED_OWNER)
      const next = (await new ConversationStore(tx).recoveryState()).queue?.[0]
      if (next) await jobs.schedule("admission:retry", Math.max(Date.now(), next.nextAttemptAt ?? 0), { queueID: next.id })
      return result
    }),
  }
  const accepted = () => storage.transaction(async tx => {
    if (!receipt || !claim.head.turnID || !await embeddedOwner(tx) || receipt !== await receiptFence(tx)) return false
    const store = new ConversationStore(tx)
    await store.patch({ phase: "running", lastReply: undefined, lastSlackReply: undefined,
      closedTurn: undefined, turnCompletion: undefined, turnRetry: undefined, blocked: undefined })
    await store.transitionTurn(claim.head.turnID, { state: "running" })
    return true
  })
  return { guarded, accepted }
}

function queueClaim(state: ConversationState): boolean {
  if (state.phase !== "admitting" || state.lifecycleJobsSealed) return false
  return state.admissionID === undefined && state.admissionStartedAt === undefined && state.turnID === undefined
}

function waitingRetryOwner(state: ConversationState, retry: StandaloneSessionWake): boolean {
  const head = state.queue?.[0]
  if (!head?.turnID || head.id !== retry.payload.queueID) return false
  const turn = turnByID(state, head.turnID)
  return turn?.state === "queued" && turn.queueID === head.id && !turn.cancellation?.requested
}

// Only the opening sweep knows the previous local admission lock has retired.
// Restore the phase atomically with reading the retry; its token and deadline
// still govern dispatch. A dispatched prompt belongs to receipt recovery.
function startupWakes(storage: ConversationTransactionStorage) {
  return storage.transaction(async tx => {
    const pending = await standaloneSessionJobs(tx).pending()
    const retry = pending.find(wake => wake.kind === "admission:retry")
    if (!retry || !await embeddedOwner(tx)) return pending
    const store = new ConversationStore(tx)
    const state = await store.recoveryState()
    if (!state.budgetReservation && queueClaim(state) && waitingRetryOwner(state, retry)) await store.advance("queued")
    return pending
  })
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
  return a.workspaceDirectory === b.workspaceDirectory && a.openCode === b.openCode && a.settings === b.settings &&
    a.observation === b.observation && a.beforeDispatch === b.beforeDispatch && a.recovery === b.recovery &&
    a.delivery === b.delivery && a.queueLimit === b.queueLimit && a.nativeWriter === b.nativeWriter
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

async function activate(options: StandaloneSessionAdmissionOptions) {
  const handle = await openStandaloneConversationStorage(options.stateDirectory, options.conversationID)
  try {
    return await createSessionHost(options, handle)
  } catch (error) {
    await handle.close().catch(() => {})
    throw error
  }
}

async function createSessionHost(
  options: StandaloneSessionAdmissionOptions,
  handle: Awaited<ReturnType<typeof openStandaloneConversationStorage>>,
): Promise<StandaloneSessionAdmission> {
  const { storage, nativeStorage, nativeExecutionUsage } = createNativeStoragePorts(handle)
  const store = new AdmissionStore(storage)
  let closed = false
  const deliver = async (event: ConversationEvent) => { if (!closed) await options.delivery.event(event) }
  const count = async (name: string) => { if (!closed) await options.delivery.count(name) }
  const prompt = async (sessionID: string, text: string, operationID: string) => {
    if (closed) throw new Error("Standalone conversation is closed")
    await options.openCode.prompt(sessionID, text, { delivery: "queue", id: `msg_${operationID}` })
    if (closed) throw new Error("Standalone prompt owner retired")
  }
  let nativeJobs: NativeJobs | undefined
  const nativeLifecycle = createStandaloneNativeLifecycle({ store, pendingNativeJob: async owner => {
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
    storage,
    store,
    settings: () => options.settings,
    jobs,
    beforeDispatch: options.beforeDispatch,
  }
  const budgetReservations = new ConversationBudgetReservations(budgetOptions)
  const observer = options.observation ? createStandaloneSessionObserver({
    conversationID: options.conversationID,
    storage,
    store,
    settings: options.settings,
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
    pendingMaintenance: () => options.recovery.pendingMaintenance?.(),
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
    return observer.pumpOnce()
  }
  // A due wake is durable; the timer only decides when to look. A pump that
  // makes no progress leaves the wake in place at the poll cadence instead of
  // spinning, and a pump that settles consumes it.
  const observationWake = async (due: StandaloneSessionWake): Promise<boolean> => {
    if (!observer) return false
    if (due.kind === "turn:observe") {
      if (admissions.active) return false
      const decision = await prepareObservation(storage, due, (id, signal) => options.openCode.context(id, { signal }), shutdown.signal)
      if (decision !== "observe") return decision !== "stale"
      if (!await hasPersistedObservationOwner(storage, store)) {
        await sessionJobs.acknowledge(due.kind, due.token)
        return false
      }
    }
    // Stale-admission recovery belongs to a dispatcher, not to observation.
    if (due.kind === "recovery:wake" && !(await store.get()).budgetReservation?.dispatched) return false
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
    conversationID: options.conversationID, store, settings: options.settings,
    async withClient() { throw new Error("Reservation recovery is ledger-only") },
  })
  async function reservedDispatchBlocked() {
    const recovery = options.recovery
    return closed || shutdown.signal.aborted || recovery.active() || recovery.pumping() ||
      await recovery.pendingMaintenance?.() || await recovery.pendingUpgrade() || await recovery.providerRepairPending() || recovery.workspacePending()
  }
  async function resumeReserved(due: StandaloneSessionWake, claim: ReservedClaim) {
    if (await reservedDispatchBlocked()) return false
    const dispatch = guardedDispatch(storage, due, claim)
    const budget = new ConversationBudgetReservations({
      ...budgetOptions, storage: dispatch.guarded,
      async beforeDispatch() {
        await options.beforeDispatch()
        if (!await confirmedHold(usage, claim) || await reservedDispatchBlocked()) throw new Error("Reservation not confirmed")
      },
    })
    try {
      const { sessionID } = claim
      if ((await options.openCode.getSession(sessionID)).id !== sessionID) return false
      const baseline = await sessions.baseline(sessionID)
      if (!await budget.markDispatched(claim.hold, baseline, { queueID: claim.head.id })) return false
      await prompt(sessionID, claim.head.text, claim.hold.reservationID)
    } catch {
      // Before the marker, keep the retry. After it, only observation may reconcile.
      return false
    }
    return !closed && dispatch.accepted()
  }
  let nextLookup = 0
  async function admissionWake(due: StandaloneSessionWake) {
    const claim = await storage.transaction(tx => reservedClaim(tx, due))
    if (claim === undefined) return retryAdmission(storage, due, () => admissions.drainQueue())
    if (!claim || Date.now() < nextLookup) return false
    nextLookup = Date.now() + 5_000
    return resumeReserved(due, claim)
  }
  const dispatchWake = async (due: StandaloneSessionWake): Promise<boolean> => {
    if (due.kind === "admission:retry") return admissionWake(due)
    // A dispatched turn's recovery wake asks for the same reconciliation as
    // observation; standalone has no separate stale-admission recovery yet.
    if (due.kind !== "turn:observe" && due.kind !== "recovery:wake") return false
    return observationWake(due)
  }
  const shutdown = new AbortController()
  const canDispatch = (due: StandaloneSessionWake) => storage.transaction(async tx =>
    await embeddedOwner(tx) && standaloneSessionJobs(tx).current(due))
  type Scan = "startup" | "sweep" | "once"
  async function runWakes(scan: Scan): Promise<boolean> {
    const pending = await (scan === "startup" ? startupWakes(storage) : sessionJobs.pending())
    let progressed = false
    for (const due of pending) {
      if (due.time > Date.now() || shutdown.signal.aborted) break
      if (!await canDispatch(due)) continue
      if (shutdown.signal.aborted) break
      if (await dispatchWake(due)) progressed = true
      if (scan === "once") break
    }
    return !closed && progressed
  }
  let waking: Promise<boolean> | undefined
  function scanWakes(scan: Scan): Promise<boolean> {
    if (!observer || shutdown.signal.aborted || waking) return Promise.resolve(false)
    waking = runWakes(scan).catch(error => {
      if (closed) return false
      if (scan === "startup") closed = true
      throw error
    }).finally(() => { waking = undefined })
    return waking
  }
  const wakeOnce = () => scanWakes("once")
  const startup = scanWakes("startup")
  const wakeTimer = observer
    ? setInterval(() => { void scanWakes("sweep").catch(() => {}) }, WAKE_INTERVAL_MS)
    : undefined
  wakeTimer?.unref?.()
  function stopWakes() {
    shutdown.abort()
    if (wakeTimer) clearInterval(wakeTimer)
  }
  async function suspendWakes(): Promise<void> {
    stopWakes()
    if (!waking) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<void>(resolve => { timer = setTimeout(resolve, 10_000) })
    try { await Promise.race([waking.catch(() => {}), deadline]) }
    finally { clearTimeout(timer) }
  }
  return {
    isLive: () => !closed,
    async message(input) {
      if (closed) return badRequest("standalone conversation is closed", 503)
      const parsed = ordinaryHttpMessage(input)
      if (parsed instanceof Response) return parsed
      if (parsed.nativeCheckGrant !== undefined &&
        (typeof parsed.nativeCheckGrant === "string" || !nativeJobs)) {
        return badRequest("requested native capability is unavailable in this standalone host", 409)
      }
      try {
        await verifySessionOwner(storage, true)
      } catch {
        return badRequest("standalone conversation ownership is unavailable", 409)
      }
      try {
        const response = await pipeline.handle(parsed)
        return closed ? badRequest("standalone conversation is closed", 503) : response
      } catch { return badRequest("conversation admission is unavailable", 503) }
    },
    activeToolOwner: call => lookupActiveToolOwner(storage, store, options.openCode, call),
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
        const result = await jobs.writer.start(parsed.revisionID, parsed.call)
        if (result.status === "queued") config.collect(jobs.host, result.requestID)
        return result
      })
    },
    async waitNativeWriter(input) {
      const jobs = nativeJobs
      const config = options.nativeWriter
      const parsed = nativeWaitInput(input)
      if (!jobs || !config || !parsed) throw new StandaloneCapabilityUnsupportedError("native-writer")
      const owner = await lookupActiveToolOwner(storage, store, options.openCode, parsed.call)
      if (!owner || owner.sessionID !== parsed.sessionID) throw new Error("native writer result has no verified active tool owner")
      const result = await jobs.writer.wait(parsed.requestID, parsed.sessionID)
      await config.afterWait?.(parsed.requestID, result)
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
      closed = true
      stopWakes()
      // Drain queued transactions, not external calls. Late callbacks retain
      // only this retired ledger and cannot write to a reopened activation.
      await handle.close()
    },
  }
}
