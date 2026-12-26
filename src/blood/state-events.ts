import { bool, wasm, writeText } from "./runtime.js"

type Command = 0 | 1 | 2
export interface StateEventsWasmExports {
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
}
