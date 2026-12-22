import { recordPermissionDecision, PERMISSION_DECISION_RECEIPT_RETENTION_MS } from "../src/accountability/permission-receipts"
import { actionLabel, bounded } from "../src/accountability/redact"
import { approvalRefusal, claimApproval } from "../src/conversation/permission-dispatch"
import { SESSION_OWNER_KEY, isEmbeddedSessionOwnerMetadata } from "../src/conversation/session-owner"
import { consistentOwner, recoveryOwner } from "../src/recovery"
import { ConversationStore, type ConversationState } from "../src/state"
import type { StandaloneConversationStorage, StandaloneConversationTransaction } from "./standalone-conversation-storage"
import type { StandaloneSessionAdmissionOptions } from "./standalone-session-admission"

function isPermissionNotFound(error: unknown): error is { requestID: string } {
  return typeof error === "object" && error !== null && "_tag" in error && error._tag === "PermissionNotFoundError"
}

const conflict = () => Response.json({ error: "not_pending" }, { status: 409 })
const notFound = () => Response.json({ ok: false, error: "unknown request" }, { status: 404 })
const unknown = () => Response.json({ error: "permission_dispatch_unknown" }, { status: 503 })

function refused(reason: "blocked" | "unknown") {
  return reason === "blocked" ? conflict() : unknown()
}

function running(state: ConversationState) {
  return state.phase === "running" && !state.lifecycleJobsSealed &&
    state.budgetReservation?.dispatched && consistentOwner(state)
}

async function notification(store: ConversationStore, requestID: string, turnID: string) {
  const entries = (await store.eventsAfter(0)).filter(({ event }) => event.type === "permission" && event.requestID === requestID)
  const event = entries[0]?.event
  if (event?.type !== "permission" || event.turnID !== turnID || !event.action) return
  if (entries.some(entry => JSON.stringify(entry.event) !== JSON.stringify(event))) return
  return { action: event.action, resources: event.resources }
}

async function pending(tx: StandaloneConversationTransaction, requestID: string) {
  if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY))) return
  const store = new ConversationStore(tx)
  const state = await store.recoveryState()
  if (!running(state) || !state.turnID || !state.sessionID || state.pending[requestID] !== state.sessionID) return
  const event = await notification(store, requestID, state.turnID)
  if (!event) return
  return { state, sessionID: state.sessionID, turnID: state.turnID, ...event }
}

type Pending = NonNullable<Awaited<ReturnType<typeof pending>>>

function matches(live: { id: string; sessionID: string; action: string; resources?: readonly string[] }, before: Pending,
  requestID: string) {
  return live.id === requestID && live.sessionID === before.sessionID && live.action === before.action &&
    JSON.stringify(live.resources) === JSON.stringify(before.resources)
}

// A single in-flight intent per admission lock. Only the original activation
// may mark it sent; cold startup cannot infer delivery from the live list.
const intentKey = "standalone:permission-intent:v1"
interface Intent {
  sessionID: string
  turnID: string
  requestID: string
  action: string | null
  key: string
  at: number
}

async function finish(tx: StandaloneConversationTransaction, conversationID: string, intent: Intent, sent: boolean) {
  const { requestID, sessionID, turnID, at, key } = intent
  if (!Number.isSafeInteger(at) || at < 0 || !key.startsWith("permissionFence:") ||
    await tx.get(key) !== "dispatching" || !isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY))) {
    throw new Error("Invalid pending permission intent")
  }
  if (Date.now() - at <= PERMISSION_DECISION_RECEIPT_RETENTION_MS) {
    await recordPermissionDecision({ ...tx, transaction: task => task(tx) }, {
      conversationID, requestID, sessionID, turnID, decision: "allow_once",
      action: intent.action, outcome: sent ? "sent" : "unknown",
      reasonCode: sent ? "operator_allow_once" : "dispatch_unknown",
      actor: { kind: "api_key", id: null }, route: "api",
      policyRevision: { settingsVersion: null, policyDigest: null },
    }, { now: at })
  }
  if (sent) {
    await new ConversationStore(tx).clearPermission(requestID, sessionID)
    await tx.put(key, "sent")
  }
  await tx.delete(intentKey)
}

export async function recoverPermissionIntent(handle: StandaloneConversationStorage) {
  await handle.transaction(async tx => {
    const intent = await tx.get<Intent>(intentKey)
    if (intent !== undefined) await finish(tx, handle.scopeID, intent, false)
  }, undefined, handle.fence)
}

async function claimOnce(tx: StandaloneConversationTransaction, before: Pending,
  live: Parameters<typeof matches>[0], requestID: string) {
  if (await tx.get(intentKey) !== undefined) return "unknown"
  const current = await pending(tx, requestID)
  if (!current || recoveryOwner(current.state) !== recoveryOwner(before.state) || !matches(live, current, requestID)) return "blocked"
  const { sessionID, turnID } = current
  const claim = await claimApproval(tx, current.state, { sessionID, requestID })
  if (typeof claim === "string") return claim
  const intent = { ...claim, sessionID, turnID, requestID, action: actionLabel(live.action), at: Date.now() }
  await tx.put(intentKey, intent)
  return intent
}

async function expire(tx: StandaloneConversationTransaction, conversationID: string, before: Pending, requestID: string) {
  if (await tx.get(intentKey) !== undefined) return unknown()
  const current = await pending(tx, requestID)
  if (!current || current.turnID !== before.turnID || current.sessionID !== before.sessionID ||
    recoveryOwner(current.state) !== recoveryOwner(before.state) ||
    !matches({ ...before, id: requestID }, current, requestID)) return conflict()
  const { sessionID, turnID } = current
  const reason = await approvalRefusal(tx, current.state, { sessionID, requestID })
  if (reason) return refused(reason)
  await new ConversationStore(tx).clearPermission(requestID, sessionID)
  await recordPermissionDecision({ ...tx, transaction: task => task(tx) }, {
    conversationID, requestID, sessionID, turnID, decision: "allow_once",
    action: null, outcome: "blocked", reasonCode: "not_pending",
    actor: { kind: "api_key", id: null }, route: "api",
    policyRevision: { settingsVersion: null, policyDigest: null },
  })
  return conflict()
}

type Observation = NonNullable<StandaloneSessionAdmissionOptions["observation"]>

async function lookup(observation: Observation, before: Pending, requestID: string) {
  const client = observation.client()
  const target = { sessionID: before.sessionID, requestID }
  const live = await client.permission.get(target, { signal: AbortSignal.timeout(10_000) })
  if (!matches(live, before, requestID)) return
  return {
    live,
    reply: () => client.permission.reply({ ...target, decision: "once" }, { signal: AbortSignal.timeout(10_000) }),
  }
}

function unavailable(requestID: string, blocked: () => Promise<boolean>) {
  return !bounded(requestID) || blocked()
}

/** Under the admission lock. Never hold SQLite open across a runtime call. */
export async function approveOnce(handle: StandaloneConversationStorage, options: StandaloneSessionAdmissionOptions,
  requestID: string, { active, blocked }: { active(): boolean; blocked(): Promise<boolean> }) {
  const observation = options.observation
  if (!observation || await unavailable(requestID, blocked)) return conflict()
  const before = await handle.transaction(tx => pending(tx, requestID), active, handle.fence)
  if (!before) return notFound()
  const permission = await lookup(observation, before, requestID).catch(error => {
    if (isPermissionNotFound(error) && error.requestID === requestID) return "expired" as const
    throw error
  })
  if (!permission || await blocked()) return conflict()

  if (permission === "expired") {
    return handle.transaction(tx => expire(tx, handle.scopeID, before, requestID), active, handle.fence)
  }
  const claim = await handle.transaction(tx => claimOnce(tx, before, permission.live, requestID), active, handle.fence)
  if (typeof claim === "string") return refused(claim)
  if (!active()) return unknown()
  const sent = await permission.reply().then(() => true, () => false)
  await handle.transaction(tx => finish(tx, handle.scopeID, claim, sent), active, handle.fence)
  return sent ? Response.json({ ok: true }) : unknown()
}
