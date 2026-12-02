import { isAbsolute } from "node:path"
import { ConversationStore, type ConversationState } from "../src/state"
import { ConversationAdmissions, type ConversationAdmissionsOptions } from "../src/conversation/admissions"
import { ConversationBudgetReservations, type BudgetSettingsPort } from "../src/conversation/budget-reservations"
import type { ConversationDeliveryControls, DeliveryControlResult } from "../src/conversation/delivery-controls"
import { ConversationMessagePipeline } from "../src/conversation/message-pipeline"
import { type MessageRequest } from "../src/conversation/requests"
import type { ConversationTransactionStorage } from "../src/conversation/mutation"
import { standaloneSessionJobs, type StandaloneSessionWake } from "./standalone-session-jobs"
import {
  openStandaloneConversationStorage,
} from "./standalone-conversation-storage"
import type { HarnessSettings } from "../src/settings"
import { SESSION_OWNER_KEY, isEmbeddedSessionOwnerMetadata, verifySessionOwner } from "../src/conversation/session-owner"
import { dispatchedWorkspaceOperation } from "../src/conversation/workspace-file-tools"
import type { ConversationEvent } from "../src/events"
import { queueCapacity } from "../src/queue"
import type { TurnRecord } from "../src/turns"
import type { makeClient } from "../src/opencode"
import { createStandaloneSessionObserver } from "./standalone-session-observer"

/** Look at the durable wake table at the product poll cadence. */
const WAKE_INTERVAL_MS = 1_000
/** A turn that still owes provider work keeps its wake at the observation cadence. */
const OBSERVE_RETRY_MS = 2_000

export interface StandaloneOpenCodeAdmissionPort {
  createSession(input: { directory: string; title: string }): Promise<{ id: string }>
  getSession(sessionID: string): Promise<{ id: string }>
  context(sessionID: string): Promise<unknown[]>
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
  settings: BudgetSettingsPort
  /** Real SDK access and workspace verification are optional; without them observe() is unsupported. */
  observation?: {
    client(): ReturnType<typeof makeClient>
    verifyWorkspace(state: ConversationState): Promise<boolean>
  }
  beforeDispatch(): Promise<void>
  recovery: Pick<ConversationAdmissionsOptions["recovery"],
    "active" | "pumping" | "pendingUpgrade" | "pendingMaintenance"> & {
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
}

export interface StandaloneToolOwner {
  operationID: string
  reservationID: string
  sessionID: string
  turnID: string
}

export interface StandaloneSessionAdmission {
  /** Handles only ordinary HTTP queue messages. All other capabilities are refused before writes. */
  message(input: unknown): Promise<Response>
  /** Authorizes only tool calls inside the assistant response to the active dispatched prompt. */
  activeToolOwner(call: unknown): Promise<StandaloneToolOwner | undefined>
  /** Reconcile and settle the currently persisted dispatched turn. */
  observe(): Promise<boolean>
  /** Run the earliest due durable wake, if any. The host calls this on a timer. */
  wakeOnce(): Promise<boolean>
  /** Stop the wake timer and wait for an in-flight wake; reopening starts it again. */
  suspendWakes(): Promise<void>
  status(): Promise<{ phase: ConversationState["phase"]; sessionID?: string; turnID?: string; queuedCount: number }>
  close(): Promise<void>
}

const ALLOWED_MESSAGE_FIELDS = new Set(["text", "idempotencyKey", "delivery", "transport"])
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

/** Open an already provisioned host. Provision the conversation and Settings directories separately first. */
export async function openStandaloneSessionAdmission(
  options: StandaloneSessionAdmissionOptions,
): Promise<StandaloneSessionAdmission> {
  if (!options.conversationID || options.conversationID.length > 256) throw new TypeError("Invalid standalone conversation ID")
  if (!isAbsolute(options.workspaceDirectory)) throw new TypeError("OpenCode workspace directory must be absolute")
  const handle = await openStandaloneConversationStorage(options.stateDirectory, options.conversationID)
  const storage: ConversationTransactionStorage = {
    ...handle.storage,
    transaction: callback => handle.transaction(transaction => callback(transaction)),
  }
  const store = new ConversationStore(storage)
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

  const budgetReservations = new ConversationBudgetReservations({
    conversationID: options.conversationID,
    storage,
    store,
    settings: () => options.settings,
    jobs,
    beforeDispatch: options.beforeDispatch,
  })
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
    event: options.delivery.event,
    count: options.delivery.count,
    waitUntil: promise => options.delivery.waitUntil(promise),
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
    prompt: async (sessionID, text, operationID) => {
      await options.openCode.prompt(sessionID, text, { delivery: "queue", id: `msg_${operationID}` })
    },
    settings: async () => ({ streaming: false } as Pick<HarnessSettings, "streaming">),
    delivery: {
      event: options.delivery.event,
      postChunked: async () => { throw new Error("Slack delivery is unsupported") },
      count: options.delivery.count,
    },
    startStream: async () => {},
    waitUntil: options.delivery.waitUntil,
  })

  const deliveryControls: Pick<ConversationDeliveryControls, "steer" | "stop"> = {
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
    prompt: async (sessionID, text, operationID) => {
      await options.openCode.prompt(sessionID, text, { delivery: "queue", id: `msg_${operationID}` })
    },
    deliver: options.delivery.event,
    count: options.delivery.count,
    settings: async () => ({ streaming: false } as Pick<HarnessSettings, "streaming">),
    startStream: () => {},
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
    // A settled turn leaves a superseded observation wake behind; consume it
    // instead of scheduling work no dispatched owner can satisfy.
    if (due.kind === "turn:observe" && !await hasPersistedObservationOwner(storage, store)) {
      await sessionJobs.acknowledge(due.kind, due.token)
      return false
    }
    // Stale-admission recovery belongs to a dispatcher, not to observation.
    if (due.kind === "recovery:wake" && !(await store.get()).budgetReservation?.dispatched) return false
    const progressed = await observe()
    if (progressed) await sessionJobs.acknowledge(due.kind, due.token)
    else if (due.kind === "turn:observe") await sessionJobs.observe(Date.now() + OBSERVE_RETRY_MS, due.payload)
    else await sessionJobs.schedule(due.kind, Date.now() + OBSERVE_RETRY_MS, due.payload)
    return progressed
  }
  const dispatchWake = async (due: StandaloneSessionWake): Promise<boolean> => {
    if (due.kind === "admission:retry") {
      // A retry that still owes work schedules its own replacement wake, so
      // this token is consumed either way.
      await admissions.drainQueue()
      await sessionJobs.acknowledge(due.kind, due.token)
      return true
    }
    // A dispatched turn's recovery wake asks for the same reconciliation as
    // observation; standalone has no separate stale-admission recovery yet.
    if (due.kind !== "turn:observe" && due.kind !== "recovery:wake") return false
    return observationWake(due)
  }
  let waking = false
  let wakesEnabled = Boolean(observer)
  const wakeOnce = async (): Promise<boolean> => {
    if (!wakesEnabled || waking) return false
    const due = await sessionJobs.next()
    if (!due || due.time > Date.now()) return false
    waking = true
    try { return await dispatchWake(due) } finally { waking = false }
  }
  const wakeTimer = wakesEnabled
    ? setInterval(() => { void wakeOnce().catch(() => {}) }, WAKE_INTERVAL_MS)
    : undefined
  wakeTimer?.unref?.()
  async function suspendWakes(): Promise<void> {
    wakesEnabled = false
    if (wakeTimer) clearInterval(wakeTimer)
    const deadline = Date.now() + 10_000
    while (waking && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
  }
  return {
    async message(input) {
      const parsed = ordinaryHttpMessage(input)
      if (parsed instanceof Response) return parsed
      try {
        await verifySessionOwner(storage, true)
      } catch {
        return badRequest("standalone conversation ownership is unavailable", 409)
      }
      try { return await pipeline.handle(parsed) }
      catch { return badRequest("conversation admission is unavailable", 503) }
    },
    activeToolOwner: call => lookupActiveToolOwner(storage, store, options.openCode, call),
    observe,
    wakeOnce,
    suspendWakes,
    async status() {
      const state = await store.get()
      return {
        phase: state.phase ?? "idle",
        ...(state.sessionID ? { sessionID: state.sessionID } : {}),
        ...(state.turnID ? { turnID: state.turnID } : {}),
        queuedCount: state.queue?.length ?? 0,
      }
    },
    async close() {
      await suspendWakes()
      await handle.close()
    },
  }
}
