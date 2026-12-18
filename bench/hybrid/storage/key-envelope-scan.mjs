// Marker-secret hygiene helpers for the synthetic #461 key-envelope fixture slice.
// Scans logs, manifests, artifacts, env/argv and error objects for unique markers and
// serializes only marker-free safe summaries. No production wiring or real custody claim.
import { refuse } from "./custody-floor-schema.mjs"
import { KEY_ENVELOPE_SYNTHETIC_LABEL } from "./key-envelope.mjs"

const FORBIDDEN_SUMMARY_KEYS = new Set([
  "dataKey", "rawDataKey", "recoveryKey", "legacyMaster", "masterKey", "master", "privateKey",
  "privatePem", "signingPrivateKey", "secret", "credential", "keyMaterial", "ciphertext",
  "archiveCiphertext", "wrappedKey", "wrap",
])

function textForScan(value) {
  if (value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value)
  if (value instanceof Error) {
    const parts = [`${value.name}: ${value.message}`, value.stack ?? ""]
    const cause = value.cause
    if (cause !== undefined) parts.push(textForScan(cause))
    try {
      const own = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, textForScan(item)]))
      parts.push(JSON.stringify(own))
    } catch { /* bounded */ }
    return parts.join("\n")
  }
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8")
  if (typeof value === "object") {
    try {
      return JSON.stringify(value, (_key, item) => {
        if (item instanceof Error) return { name: item.name, message: item.message, stack: item.stack }
        if (item instanceof Uint8Array) return Buffer.from(item).toString("utf8")
        return item
      }) ?? String(value)
    } catch {
      return String(value)
    }
  }
  return String(value)
}

function normalizeMarkers(markers) {
  if (!Array.isArray(markers) || markers.length === 0) refuse("marker list is required")
  return markers.map((marker, index) => {
    if (typeof marker === "string") {
      if (marker.length === 0) refuse("marker must be non-empty")
      return { name: `marker-${index}`, value: marker }
    }
    if (!marker || typeof marker.name !== "string" || marker.name.length === 0 ||
      typeof marker.value !== "string" || marker.value.length === 0) refuse("marker entry is malformed")
    return { name: marker.name, value: marker.value }
  })
}

export function scanForMarkerLeaks({ markers, surfaces } = {}) {
  const normalized = normalizeMarkers(markers)
  if (!Array.isArray(surfaces)) refuse("scan surface list is required")
  const leaks = []
  const scannedSurfaces = []
  for (const surface of surfaces) {
    if (!surface || typeof surface.name !== "string" || surface.name.length === 0) refuse("scan surface is malformed")
    const text = textForScan(surface.value)
    scannedSurfaces.push(surface.name)
    for (const marker of normalized) {
      if (text.includes(marker.value)) leaks.push({ surface: surface.name, marker: marker.name })
    }
  }
  return {
    status: leaks.length === 0 ? "clean" : "leaked",
    synthetic: true,
    label: KEY_ENVELOPE_SYNTHETIC_LABEL,
    scannedSurfaces,
    checkedMarkers: normalized.map(marker => marker.name),
    leaks,
  }
}

export function assertNoMarkerLeaks(options = {}) {
  const report = scanForMarkerLeaks(options)
  if (report.status !== "clean") {
    const detail = report.leaks.map(leak => `${leak.marker}@${leak.surface}`).join(", ")
    refuse(`marker secret leak detected (${detail})`)
  }
  return report
}

function assertSafeValueShape(value, path = "") {
  if (value === null || value === undefined) return
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return
  if (value instanceof Uint8Array) refuse(`safe summary contains raw bytes at ${path || "root"}`)
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafeValueShape(item, `${path}[${index}]`))
    return
  }
  if (typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_SUMMARY_KEYS.has(key)) refuse(`safe summary contains forbidden key ${key}`)
      assertSafeValueShape(item, path ? `${path}.${key}` : key)
    }
  }
}

/** Serialize a summary only when it has no secret-shaped fields and contains no marker values. */
export function serializeSafeSummary(value, markers = []) {
  assertSafeValueShape(value)
  const text = JSON.stringify(value)
  if (typeof text !== "string") refuse("safe summary is not serializable")
  if (markers.length > 0) {
    const normalized = normalizeMarkers(markers)
    for (const marker of normalized) {
      if (text.includes(marker.value)) refuse(`safe summary contains marker ${marker.name}`)
    }
  }
  return text
}
