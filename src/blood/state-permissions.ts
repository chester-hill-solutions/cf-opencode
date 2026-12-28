import type { ConversationState, PermissionNotification } from "../conversation-state.js"
import { wasm } from "./runtime.js"
import type { PermissionFact } from "./wasm-state-permissions.js"

const step = wasm.state_permission_step

export function rememberBatch(ids: string[]): boolean {
  return step(2, ids.length === 0) === 1
}

// The snapshot scan reads the notification lazily. Rebuild and update
// have already captured the exact object they will reuse or spread.
function ownsRow(state: ConversationState, id: string, sessionID: string, notice: () => PermissionNotification | undefined): boolean {
  return step(8, state.pending[id] === sessionID) === 9 && step(9, notice()?.sessionID === sessionID) === 1
}

function decide(first: PermissionFact, observations: Partial<Record<PermissionFact, () => boolean>>): boolean {
  let fact: PermissionFact | 0 | 1 = first
  while (fact !== 0 && fact !== 1) {
    const read = observations[fact]
    if (!read) throw new Error("Unexpected permission transition")
    fact = step(fact, Boolean(read()))
  }
  return fact === 1
}

export function syncSnapshot(state: ConversationState, sessionID: string, requestIDs: string[]): boolean {
  return decide(3, {
    3: () => state.sessionID === sessionID,
    4: () => requestIDs.length === Object.keys(state.pending).length,
    5: () => requestIDs.length === Object.keys(state.permissionNotifications ?? {}).length,
    6: () => requestIDs.every(id => ownsRow(state, id, sessionID, () => state.permissionNotifications?.[id])),
  })
}

export function reuseNotification(state: ConversationState, id: string, sessionID: string, saved: PermissionNotification | undefined): saved is PermissionNotification {
  return ownsRow(state, id, sessionID, () => saved)
}

export function updateNotification(state: ConversationState, id: string, sessionID: string, saved: PermissionNotification | undefined): saved is PermissionNotification {
  return step(7, state.sessionID === sessionID) === 8 && reuseNotification(state, id, sessionID, saved)
}

export function clearRequest(state: ConversationState, id: string, sessionID?: string): boolean {
  return decide(10, {
    10: () => Boolean(sessionID),
    11: () => state.pending[id] === sessionID,
    12: () => Boolean(state.pending[id]),
    13: () => Boolean(state.permissionNotifications?.[id]),
  })
}
