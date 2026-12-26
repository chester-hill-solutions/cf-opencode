import type { ConversationState, LegacyQueuedMessage, QueuedMessage, Transport } from "../conversation-state.js"
import { callOut, wasm } from "./runtime.js"

const defaults: {
  id: string
  enqueuedAt: number
  sources: [Transport, Transport]
  protected: string[]
  provenance: string
} = JSON.parse(callOut(wasm.state_read_defaults))

function singleton(legacy: LegacyQueuedMessage): QueuedMessage {
  return {
    ...legacy,
    id: legacy.id ?? defaults.id,
    enqueuedAt: legacy.enqueuedAt ?? defaults.enqueuedAt,
    source: legacy.source ?? defaults.sources[legacy.slack ? 1 : 0],
  }
}

function queueFor(state: ConversationState | undefined) {
  const legacy = state?.queued
  const action = wasm.state_read_queue(Number(Array.isArray(state?.queue)), Number(Boolean(legacy)))
  if (action === 1) return state?.queue
  if (action === 2 && legacy) return [singleton(legacy)]
  return []
}

function objectField<K extends "pending" | "permissionNotifications">(state: ConversationState | undefined, key: K) {
  if (wasm.state_read_field(1, Boolean(state?.[key])) !== 2) return {}
  return wasm.state_read_field(2, typeof state?.[key] === "object") ? state?.[key] : {}
}

export function storedConversation(state: ConversationState | undefined): ConversationState {
  const queue = queueFor(state)
  const { queued: _legacyQueued, ...normalized } = state ?? {}
  return {
    ...normalized,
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
