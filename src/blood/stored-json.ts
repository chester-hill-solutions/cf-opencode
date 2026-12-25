import { bool, callText, jsonForBlood, writeText } from "./runtime.js"

export const UNDEFINED_MARKER = "__aboiteauUndefined__"

function isUndefinedMarker(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  return keys.length === 1 && keys[0] === UNDEFINED_MARKER && record[UNDEFINED_MARKER] === true
}

export function decodeStoredJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeStoredJson)
  if (value === null || typeof value !== "object") return value
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = isUndefinedMarker(item) ? undefined : decodeStoredJson(item)
  }
  return out
}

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