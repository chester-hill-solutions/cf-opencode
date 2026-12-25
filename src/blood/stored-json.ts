import { bool, callText, jsonForBlood, writeText } from "./runtime.js"

export const UNDEFINED_MARKER = "__aboiteauUndefined__"

function isUndefinedMarker(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  return keys.length === 1 && keys[0] === UNDEFINED_MARKER && record[UNDEFINED_MARKER] === true
}

/** Preserve own undefined values across the JSON boundary; Blood echoes the marker back. */
export function encodeBloodUndefined(value: unknown): unknown {
  if (value === undefined) return { [UNDEFINED_MARKER]: true }
  if (Array.isArray(value)) return value.map(encodeBloodUndefined)
  if (value === null || typeof value !== "object") return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) out[key] = encodeBloodUndefined(item)
  return out
}

/** Restore explicit Blood undefined markers so optional keys stay present. */
export function decodeBloodUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeBloodUndefined)
  if (isUndefinedMarker(value)) return undefined
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) out[key] = decodeBloodUndefined(item)
    return out
  }
  return value
}

export const decodeStoredJson = decodeBloodUndefined

export function callStoredTextJson<T>(
  encoded: string,
  invoke: (input: number, length: number, out: number, outLength: number) => number,
): T {
  return decodeStoredJson(JSON.parse(callText(invoke, encoded))) as T
}

export function callBoolJson(
  input: unknown,
  invoke: (input: number, length: number) => number,
): boolean {
  const encoded = writeText(jsonForBlood(input))
  return bool(invoke(encoded.pointer, encoded.length))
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
  return decodeStoredJson(JSON.parse(callText(invoke, jsonForBlood(input)))) as T
}
