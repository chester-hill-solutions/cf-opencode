import { recordPermissionDecision } from "../src/accountability/permission-receipts"
import { actionLabel, bounded } from "../src/accountability/redact"
import { claimApproval } from "../src/conversation/permission-dispatch"
import { SESSION_OWNER_KEY, isEmbeddedSessionOwnerMetadata } from "../src/conversation/session-owner"
import { consistentOwner, recoveryOwner } from "../src/recovery"
import { ConversationStore } from "../src/state"
import type { StandaloneConversationStorage, StandaloneConversationTransaction } from "./standalone-conversation-storage"
import type { StandaloneSessionAdmissionOptions } from "./standalone-session-admission"

const conflict = () => Response.json({ error: "not_pending" }, { status: 409 })
const unknown = () => Response.json({ error: "permission_dispatch_unknown" }, { status: 503 })

async function pending(tx: StandaloneConversationTransaction, requestID: string) {
  if (!isEmbeddedSessionOwnerMetadata(SESSION_OWNER_KEY, await tx.get(SESSION_OWNER_KEY))) return
  const store = new ConversationStore(tx)
  const state = await store.recoveryState()
  if (state.phase !== "running" || !state.turnID || !state.sessionID || state.lifecycleJobsSealed ||
    !state.budgetReservation?.dispatched || !consistentOwner(state) || state.pending[requestID] !== state.sessionID) return
  const entry = (await store.eventsAfter(0)).find(({ event }) => event.type === "permission" && event.requestID === requestID)
  const event = entry?.event
  if (event?.type !== "permission" || event.turnID !== state.turnID || !event.action) return
  return { state, sessionID: state.sessionID, turnID: state.turnID, action: event.action, resources: event.resources }
}

/** Under the admission lock. Never hold SQLite open across a runtime call. */
export async function approveOnce(handle: StandaloneConversationStorage, options: StandaloneSessionAdmissionOptions,
  requestID: string, active: () => boolean, blocked: () => Promise<boolean>) {
  if (!bounded(requestID) || !options.observation || await blocked()) return conflict()
  const before = await handle.transaction(tx => pending(tx, requestID), active, handle.fence)
  if (!before) return conflict()
  const { sessionID, turnID } = before
  const client = options.observation.client()
  const target = { sessionID, requestID }
  const live = await client.permission.get(target, { signal: AbortSignal.timeout(10_000) })
  if (live.id !== requestID || live.sessionID !== sessionID || live.action !== before.action ||
    JSON.stringify(live.resources) !== JSON.stringify(before.resources) || await blocked()) return conflict()

  const claim = await handle.transaction(async tx => {
    const current = await pending(tx, requestID)
    if (!current || recoveryOwner(current.state) !== recoveryOwner(before.state)) return "blocked"
    return claimApproval(tx, current.state, target)
  }, active, handle.fence)
  if (claim === "unknown") return unknown()
  if (claim === "blocked") return conflict()
  if (!active()) return unknown()
  let sent = false
  try {
    await client.permission.reply({ ...target, decision: "once" }, { signal: AbortSignal.timeout(10_000) })
    sent = true
  } catch { /* An unanswered dispatch remains fenced across restart. */ }
  await handle.transaction(async tx => {
    await recordPermissionDecision({ ...tx, transaction: task => task(tx) }, {
      conversationID: options.conversationID, requestID, sessionID, turnID, decision: "allow_once",
      action: actionLabel(live.action), outcome: sent ? "sent" : "unknown",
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