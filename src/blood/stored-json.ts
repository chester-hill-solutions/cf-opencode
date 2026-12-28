import { bool, callText, jsonForBlood, writeText } from "./runtime.js"

export const UNDEFINED_MARKER = "__aboiteauUndefined__"

function isUndefinedMarker(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  return keys.length === 1 && keys[0] === UNDEFINED_MARKER && record[UNDEFINED_MARKER] === true
}

// JSON keys are data even when an inherited setter has the same name.
function mapFields(value: object, transform: (item: unknown) => unknown) {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, transform(item)]))
}

/** Preserve own undefined values across the JSON boundary; Blood echoes the marker back. */
export function encodeBloodUndefined(value: unknown): unknown {
  if (value === undefined) return { [UNDEFINED_MARKER]: true }
  if (Array.isArray(value)) return value.map(encodeBloodUndefined)
  if (value === null || typeof value !== "object") return value
  return mapFields(value, encodeBloodUndefined)
}

/** Restore explicit Blood undefined markers so optional keys stay present. */
export function decodeBloodUndefined(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeBloodUndefined)
  if (isUndefinedMarker(value)) return undefined
  if (value !== null && typeof value === "object") {
    return mapFields(value, decodeBloodUndefined)
  }
  return value
}

export const decodeStoredJson = decodeBloodUndefined

// JSON.parse already owns a fresh tree. Only walk it when a marker might
// be present, including when a marker key uses Unicode escapes.
function parseStored<T>(text: string): T {
  const value: unknown = JSON.parse(text)
  return (text.includes(UNDEFINED_MARKER) || text.includes("\\u")
    ? decodeStoredJson(value) : value) as T
}

export function callStoredTextJson<T>(
  encoded: string,
  invoke: (input: number, length: number, out: number, outLength: number) => number,
): T {
  return parseStored<T>(callText(invoke, encoded))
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
  return callStoredTextJson<T>(jsonForBlood(input), invoke)
}
