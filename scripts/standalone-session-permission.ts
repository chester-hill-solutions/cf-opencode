import { recordPermissionDecision } from "../src/accountability/permission-receipts"
import { actionLabel, bounded } from "../src/accountability/redact"
import { claimApproval } from "../src/conversation/permission-dispatch"
import { SESSION_OWNER_KEY, isEmbeddedSessionOwnerMetadata } from "../src/conversation/session-owner"
import { consistentOwner, recoveryOwner } from "../src/recovery"
import { ConversationStore, type ConversationState } from "../src/state"
import type { StandaloneConversationStorage, StandaloneConversationTransaction } from "./standalone-conversation-storage"
import type { StandaloneSessionAdmissionOptions } from "./standalone-session-admission"

const conflict = () => Response.json({ error: "not_pending" }, { status: 409 })
const unknown = () => Response.json({ error: "permission_dispatch_unknown" }, { status: 503 })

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

/** Under the admission lock. Never hold SQLite open across a runtime call. */
export async function approveOnce(handle: StandaloneConversationStorage, options: StandaloneSessionAdmissionOptions,
  requestID: string, { active, blocked }: { active(): boolean; blocked(): Promise<boolean> }) {
  if (!bounded(requestID) || !options.observation || await blocked()) return conflict()
  const before = await handle.transaction(tx => pending(tx, requestID), active, handle.fence)
  if (!before) return conflict()
  const { sessionID, turnID } = before
  const client = options.observation.client()
  const target = { sessionID, requestID }
  const live = await client.permission.get(target, { signal: AbortSignal.timeout(10_000) })
  if (!matches(live, before, requestID) || await blocked()) return conflict()

  const claim = await handle.transaction(async tx => {
    const current = await pending(tx, requestID)
    if (!current || recoveryOwner(current.state) !== recoveryOwner(before.state) || !matches(live, current, requestID)) return "blocked"
    return claimApproval(tx, current.state, target)
  }, active, handle.fence)
  if (claim === "unknown") return unknown()
  if (claim === "blocked") return conflict()
  if (!active()) return unknown()
  return dispatch(handle, { sessionID, turnID, requestID, action: live.action, key: claim.key }, active,
    () => client.permission.reply({ ...target, decision: "once" }, { signal: AbortSignal.timeout(10_000) }))
}

async function dispatch(handle: StandaloneConversationStorage,
  claim: { sessionID: string; turnID: string; requestID: string; action: string; key: string },
  active: () => boolean, reply: () => Promise<unknown>) {
  const { requestID, sessionID, turnID } = claim
  let sent = false
  try {
    await reply()
    sent = true
  } catch { /* An unanswered dispatch remains fenced across restart. */ }
  await handle.transaction(async tx => {
    await recordPermissionDecision({ ...tx, transaction: task => task(tx) }, {
      conversationID: handle.scopeID, requestID, sessionID, turnID, decision: "allow_once",
      action: actionLabel(claim.action), outcome: sent ? "sent" : "unknown",
      reasonCode: sent ? "operator_allow_once" : "dispatch_unknown",
      actor: { kind: "api_key", id: null }, route: "api",
      policyRevision: { settingsVersion: null, policyDigest: null },
    })
    if (sent) {
      await new ConversationStore(tx).clearPermission(requestID, sessionID)
      await tx.put(claim.key, "sent")
    }
  }, active, handle.fence)
  return sent ? Response.json({ ok: true }) : unknown()
}
