import { benignSlackControlCommand, type BenignSlackControlCommand, type ConversationState } from "./conversation-state"

function plainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function safeIdentifier(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return false
  }
  return true
}

function validBenignEvent(event: unknown, expectedId: string, seenIds: Set<string>): boolean {
  if (!plainRecord(event) || Object.keys(event).sort().join(",") !== "command,id") return false
  if (!safeIdentifier(event.id) || event.id !== expectedId || seenIds.has(event.id)) return false
  if (typeof event.command !== "string" || !benignSlackControlCommand(event.command)) return false
  seenIds.add(event.id)
  return true
}

function benignHistoryShape(value: unknown): value is { events: unknown[] } {
  if (!plainRecord(value)) return false
  if (Object.keys(value).sort().join(",") !== "events,kind,schemaVersion") return false
  if (value.schemaVersion !== 1 || value.kind !== "benign_only") return false
  return Array.isArray(value.events)
}

function validBenignEventWindow(events: unknown[], seen: string[]): boolean {
  if (events.length < 1 || events.length > 200) return false
  return events.length === seen.length
}

/** The entire current dedupe window must have trusted, explicit provenance. */
export function hasBenignSlackControlHistory(state: ConversationState): boolean {
  const value: unknown = state.slackControlHistory
  if (!benignHistoryShape(value)) return false
  if (!validBenignEventWindow(value.events, state.seen)) return false
  const ids = new Set<string>()
  for (let index = 0; index < value.events.length; index++) {
    if (!validBenignEvent(value.events[index], state.seen[index] ?? "", ids)) return false
  }
  return true
}

export function benignTombstone(value: unknown): value is { schemaVersion: 1; kind: "benign_slack_control"; at: number; command: BenignSlackControlCommand } {
  if (!plainRecord(value) || Object.keys(value).sort().join(",") !== "at,command,kind,schemaVersion") return false
  if (value.schemaVersion !== 1 || value.kind !== "benign_slack_control") return false
  if (typeof value.at !== "number" || !Number.isSafeInteger(value.at) || value.at < 0) return false
  return typeof value.command === "string" && Boolean(benignSlackControlCommand(value.command))
}

/** Only this explicit row shape may bypass the fresh-workspace storage guard. */
export function isBenignSlackControlTombstones(value: unknown, state: ConversationState): boolean {
  if (!hasBenignSlackControlHistory(state) || !plainRecord(value)) return false
  return Object.entries(value).every(([id, entry]) => safeIdentifier(id) && benignTombstone(entry))
}
