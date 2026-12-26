import { bool, wasm, writeText } from "./runtime.js"

type Command = 0 | 1 | 2
export interface StateEventsWasmExports {
  state_reply(stage: number, yes: boolean): number
  state_archive(retained: boolean, workOrder: number): 0 | 1 | 2
  state_workspace_event(command: Command, present: number, same: number): number
  state_advance(same: boolean, allowed: number): number
  state_window(): number
  state_command(pointer: number, size: number): Command
  state_fields(row: number, pointer: number, size: number): number
  state_version(version: number): number
  state_kind(tombstone: boolean, pointer: number, size: number): number
  state_length(length: number, history: boolean): number
  state_clean_chunk(pointer: number, size: number): number
  state_history_row(matches: boolean, prior: number): number
  state_safe_time(at: number): number
  state_timestamp(at: number): number
  state_blocked(now: number, at: number): number
  state_expired(now: number, at: number): number
  state_preserve(control: number, proven: boolean): number
  state_claim(duplicate: boolean, command: Command, provenance: number): 0 | 1 | 2 | 3
  state_mark(control: number, unproven: boolean): 0 | 1 | 2
}

// Only successful vocabulary matches are cached. Never retain event IDs or arbitrary keys.
const commands = new Map<string, Command>()
export function commandCode(value: unknown): Command {
  if (typeof value !== "string" || value.length > 32) return 0
  const known = commands.get(value)
  if (known) return known
  const { pointer, length } = writeText(value)
  const code = wasm.state_command(pointer, length)
  if (code) commands.set(value, code)
  return code
}

const rows = { history: 1, event: 2, tombstone: 3 }
const fieldLists = new Map<keyof typeof rows, string>()
export function eventFields(value: object, row: keyof typeof rows): boolean {
  const keys = Object.keys(value).sort().join(",")
  if (fieldLists.get(row) === keys) return true
  if (keys.length > 64) return false
  const { pointer, length } = writeText(keys)
  if (!wasm.state_fields(rows[row], pointer, length)) return false
  fieldLists.set(row, keys)
  return true
}

export function eventHeader(value: Record<string, unknown>, tombstone: boolean): boolean {
  const version = value.schemaVersion
  if (typeof version !== "number" || !wasm.state_version(version)) return false
  const kind = value.kind
  if (typeof kind !== "string" || kind.length > 32) return false
  const { pointer, length } = writeText(kind)
  return bool(wasm.state_kind(tombstone, pointer, length))
}

// Length and equality use original UTF-16. Only ASCII controls matter here;
// even changing getters returning a longer second string use bounded chunks.
export function cleanEventID(id: string): boolean {
  const text = typeof id === "string" ? id : `${id}`
  for (let i = 0; i < text.length; i += 256) {
    const { pointer, length } = writeText(text.slice(i, i + 256))
    if (!wasm.state_clean_chunk(pointer, length)) return false
  }
  return true
}

export function validEventID(id: string): boolean {
  return id.length > 0 && bool(wasm.state_length(id.length, false)) && cleanEventID(id)
}

export function safeTime(value: unknown): boolean {
  return typeof value === "number" && bool(wasm.state_safe_time(value))
}

export const eventPolicy = {
  window: wasm.state_window(),
  historyLength: (length: number) => bool(wasm.state_length(length, true)),
  matches: (same: boolean, duplicate: () => boolean) => bool(wasm.state_history_row(same, Number(same && duplicate()))),
  idLength: (length: number) => bool(wasm.state_length(length, false)),
  timestamp: (at: number) => bool(wasm.state_timestamp(at)),
  blocked: (now: number, at: unknown) => typeof at === "number" && bool(wasm.state_blocked(now, at)),
  expired: (now: number, at: number) => bool(wasm.state_expired(now, at)),
  preserve: (control: number, proven: boolean) => bool(wasm.state_preserve(control, proven)),
  claim(duplicate: boolean, command: Command, provenance: () => boolean) {
    const plan = wasm.state_claim(duplicate, command, -1)
    return plan === 2 ? wasm.state_claim(false, command, Number(provenance())) : plan
  },
  mark: wasm.state_mark,
  discard: (retained: boolean) => wasm.state_archive(retained, 0) === 1,
  discardWorkOrder: (present: boolean) => wasm.state_archive(false, Number(present)) === 2,
  workspace: (command: Command) => wasm.state_workspace_event(command, -1, -1) === 1,
  replay(command: Command, present: boolean, matches: () => boolean) {
    const step = wasm.state_workspace_event(command, Number(present), -1)
    if (step !== 3) return false
    if (wasm.state_workspace_event(command, 1, Number(matches())) === 5) throw new Error("Invalid workspace event identity")
    return true
  },
  advance(same: boolean, allowed: () => boolean) {
    const step = wasm.state_advance(same, -1)
    return step === 3 ? wasm.state_advance(false, Number(allowed())) : step
  },
}

// Structural observations keep the standalone runtime independent of Worker types.
type Frame = { type: string; turnID?: string }
type Entry = { event: Frame }
type Assistant = Frame & { type: "assistant"; text: string }

// Both outcomes depend only on the step and a boolean. Cache them once
// so a full history miss never needs 200 host/Wasm crossings.
function replyStep(stage: number) {
  const no = wasm.state_reply(stage, false), yes = wasm.state_reply(stage, true)
  return (fact: boolean) => fact ? yes : no
}
const evictKind = replyStep(0), liveTurn = replyStep(1)
const evictTurn = replyStep(2), liveKind = replyStep(3)

export function archiveCandidate(event: Frame): event is Assistant & { turnID: string } {
  const step = evictKind(event.type === "assistant")
  return step === 2 && evictTurn(Boolean(event.turnID)) === 1
}

// Keep find's second entry read and the caller's second kind read. Both
// are observable on accessor-backed logs, as is the reversed output scan.
export function latestReply(events: Entry[], id: string): Assistant | undefined {
  const latest = events.reverse().find(({ event }) => {
    const step = liveTurn(event.turnID === id)
    return step === 3 && liveKind(event.type === "assistant") === 1
  })?.event
  return liveKind(latest?.type === "assistant") === 1 ? latest as Assistant : undefined
}

export function hasTurnOutput(reply: string | undefined, events: Entry[], id: string) {
  return wasm.state_reply(4, reply !== undefined) === 1 || events.some(({ event }) => event.turnID === id)
}
