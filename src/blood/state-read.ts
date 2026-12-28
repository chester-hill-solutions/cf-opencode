import type { ConversationState } from "../conversation-state.js"
import { callOut, wasm } from "./runtime.js"

const defaults: {
  protected: string[]
  provenance: string
} = JSON.parse(callOut(wasm.state_read_defaults))

function objectField<K extends "pending" | "permissionNotifications">(state: ConversationState | undefined, key: K) {
  if (wasm.state_read_field(1, Boolean(state?.[key])) !== 2) return {}
  return wasm.state_read_field(2, typeof state?.[key] === "object") ? state?.[key] : {}
}

export function storedConversation(state: ConversationState | undefined): ConversationState {
  const queue = wasm.state_read_queue(Number(Array.isArray(state?.queue)), 0) === 1 ? state?.queue : []
  return {
    ...state,
    queue,
    seen: wasm.state_read_field(0, Array.isArray(state?.seen)) ? state?.seen as string[] : [],
    pending: objectField(state, "pending") as ConversationState["pending"],
    permissionNotifications: objectField(state, "permissionNotifications"),
  }
}

export function protectedPatch(patch: Partial<ConversationState>) {
  const index = defaults.protected.findIndex(key => Object.hasOwn(patch, key))
  if (index === 0) throw new Error(defaults.provenance)
  return index > 0
}
