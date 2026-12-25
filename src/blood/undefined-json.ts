import { callText, jsonForBlood, writeText } from "./runtime.js"

const BLOOD_UNDEFINED_MARKER = "__aboiteauUndefined__"

function isBloodUndefinedMarker(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  return keys.length === 1 && keys[0] === BLOOD_UNDEFINED_MARKER && record[BLOOD_UNDEFINED_MARKER] === true
}

/** Restore explicit Blood undefined markers in place so optional keys stay present. */
export function decodeBloodUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeBloodUndefined)
  if (value !== null && typeof value === "object") {
    if (isBloodUndefinedMarker(value)) return undefined
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = decodeBloodUndefined(item)
    return out
  }
  return value
}

/** Calls a scalar Blood flag export with one JSON input; true for 1. */
export function callFlag(input: unknown, invoke: (input: number, length: number) => number): boolean {
  const encoded = writeText(jsonForBlood(input))
  return invoke(encoded.pointer, encoded.length) === 1
}

/** JSON call that restores explicit Blood undefined markers. */
export function callDecodedJson<T>(
  input: unknown,
  invoke: (input: number, length: number, out: number, outLength: number) => number,
): T {
  return decodeBloodUndefined(JSON.parse(callText(invoke, jsonForBlood(input)))) as T
}
