/** Deterministic canonical JSON and digests for accountability bundles. */

import { sha256Hex } from "../control-auth"

export type CanonicalValue =
  | null
  | boolean
  | number
  | string
  | CanonicalValue[]
  | { [key: string]: CanonicalValue }

/** Sort object keys recursively, reject values that cannot round-trip deterministically. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalValue(value))
}

function canonicalValue(value: unknown): CanonicalValue {
  if (value === null) return null
  if (typeof value === "boolean" || typeof value === "string") return value
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Canonical JSON rejects non-finite numbers")
    return Object.is(value, -0) ? 0 : value
  }
  if (Array.isArray(value)) return canonicalArray(value)
  if (typeof value === "object") return canonicalObject(value as Record<string, unknown>)
  throw new Error("Canonical JSON rejects unsupported values")
}

function canonicalArray(value: unknown[]): CanonicalValue[] {
  const output: CanonicalValue[] = []
  for (let index = 0; index < value.length; index++) {
    if (!(index in value)) throw new Error("Canonical JSON rejects sparse arrays")
    output.push(canonicalValue(value[index]))
  }
  return output
}

const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"])

function canonicalObject(record: Record<string, unknown>): CanonicalValue {
  const prototype = Object.getPrototypeOf(record)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("Canonical JSON requires plain objects")
  }
  const output = Object.create(null) as { [key: string]: CanonicalValue }
  for (const key of Object.keys(record).sort()) {
    if (DANGEROUS_KEYS.has(key)) throw new Error("Canonical JSON rejects dangerous keys")
    const item = record[key]
    if (item === undefined) throw new Error("Canonical JSON rejects undefined values")
    output[key] = canonicalValue(item)
  }
  return output
}

export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** Canonical NDJSON bytes for an ordered record list; empty lists hash the empty string. */
export function canonicalRecordsText(records: readonly unknown[]): string {
  return records.length ? records.map(canonicalJson).join("\n") + "\n" : ""
}

export function recordsByteLength(records: readonly unknown[]): number {
  return new TextEncoder().encode(canonicalRecordsText(records)).byteLength
}

export function recordsDigest(records: readonly unknown[]): Promise<string> {
  return sha256Hex(canonicalRecordsText(records))
}

export function bundleDigest(value: unknown): Promise<string> {
  return sha256Hex(canonicalJson(value))
}

export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

export function isSha256Hex(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value)
}

function inRange(code: number, start: number, end: number): boolean {
  return code >= start && code <= end
}

function isHiddenFormatCode(code: number): boolean {
  if (inRange(code, 0x200b, 0x200f)) return true
  if (inRange(code, 0x202a, 0x202e)) return true
  return inRange(code, 0x2066, 0x2069)
}

function isControlCode(code: number): boolean {
  if (code < 32 || inRange(code, 127, 159)) return true
  if (code === 0x2028 || code === 0x2029 || code === 0xfeff) return true
  return isHiddenFormatCode(code)
}

export function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    if (isControlCode(value.charCodeAt(index))) return true
  }
  return false
}
