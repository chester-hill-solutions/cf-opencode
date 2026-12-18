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
  if (Array.isArray(value)) return value.map(canonicalValue)
  if (typeof value === "object") return canonicalObject(value as Record<string, unknown>)
  throw new Error("Canonical JSON rejects unsupported values")
}

function canonicalObject(record: Record<string, unknown>): CanonicalValue {
  const prototype = Object.getPrototypeOf(record)
  if (prototype !== Object.prototype && prototype !== null) {
    throw new Error("Canonical JSON requires plain objects")
  }
  const output: { [key: string]: CanonicalValue } = {}
  for (const key of Object.keys(record).sort()) {
    const item = record[key]
    if (item === undefined) throw new Error("Canonical JSON rejects undefined values")
    output[key] = canonicalValue(item)
  }
  return output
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

export function hasControl(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || code === 127) return true
  }
  return false
}
