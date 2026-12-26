import { cleanEventID, eventFields, eventHeader, eventPolicy, safeTime, validEventID } from "./blood/state-events.js"
import { benignSlackControlCommand, type BenignSlackControlCommand, type ConversationState } from "./conversation-state.js"

function plainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

/** The entire current dedupe window must have trusted, explicit provenance. */
export function hasBenignSlackControlHistory(state: ConversationState): boolean {
  const value: unknown = state.slackControlHistory
  if (!plainRecord(value) || !eventFields(value, "history") || !eventHeader(value, false)) return false
  if (!Array.isArray(value.events) || value.events.length < 1 ||
    !eventPolicy.historyLength(value.events.length) || value.events.length !== state.seen.length) return false
  const ids = new Set<string>()
  return value.events.every((event: unknown, index: number) => {
    if (!plainRecord(event) || !eventFields(event, "event") || !historyID(event)) return false
    if (!eventPolicy.matches(event.id === state.seen[index], () => ids.has(event.id))) return false
    if (typeof event.command !== "string" || !benignSlackControlCommand(event.command)) return false
    ids.add(event.id)
    return true
  })
}

// Keep separate property reads: persisted adapters can expose accessors.
function historyID(event: Record<string, unknown>): event is Record<string, unknown> & { id: string } {
  return typeof event.id === "string" && Boolean(event.id) && eventPolicy.idLength(event.id.length) && cleanEventID(event.id)
}

export function benignTombstone(value: unknown): value is { schemaVersion: 1; kind: "benign_slack_control"; at: number; command: BenignSlackControlCommand } {
  return plainRecord(value) && eventFields(value, "tombstone") && eventHeader(value, true) &&
    typeof value.at === "number" && safeTime(value.at) && eventPolicy.timestamp(value.at) &&
    typeof value.command === "string" && Boolean(benignSlackControlCommand(value.command))
}

/** Only this explicit row shape may bypass the fresh-workspace storage guard. */
export function isBenignSlackControlTombstones(value: unknown, state: ConversationState): boolean {
  return hasBenignSlackControlHistory(state) && plainRecord(value) && Object.entries(value).every(([id, entry]) =>
    validEventID(id) && benignTombstone(entry))
}

const SEEN_LIMIT = eventPolicy.window

export function claimedHistory(state: ConversationState, id: string, command?: BenignSlackControlCommand): ConversationState["slackControlHistory"] {
  if (!command) return undefined
  return {
    schemaVersion: 1, kind: "benign_only",
    events: [...(state.slackControlHistory?.events ?? []), { id, command }].slice(-SEEN_LIMIT),
  }
}

export function purgeTombstones(store: Record<string, unknown>, control: number, now: number): void {
  for (const [id, ts] of Object.entries(store)) {
    // Harmless controls cannot erase legacy evidence. Re-read before coercion.
    if (eventPolicy.preserve(control, Boolean(control) && benignTombstone(ts))) continue
    if (eventPolicy.expired(now, Number(benignTombstone(ts) ? ts.at : ts))) delete store[id]
  }
}
