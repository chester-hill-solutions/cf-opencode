// Synthetic recovery-key custody channel for the #461 key-envelope fixture (B-side only).
// File-path based; the raw recovery key never appears in reports, argv or environment.
import { createHash } from "node:crypto"
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, writeFileSync,
} from "node:fs"
import { dirname } from "node:path"
import {
  KEY_ENVELOPE_FORMATS, KEY_ENVELOPE_SYNTHETIC_LABEL, decodeCanonicalBase64,
  encodeBase64, unwrapArchiveDataKeyWithKey, wrapArchiveDataKeyWithKey,
} from "./key-envelope.mjs"
import { exact, literal, refuse } from "./custody-floor-schema.mjs"

const KEY_LENGTH = 32

function fingerprintOf(keyBytes) {
  return createHash("sha256").update(keyBytes).digest("hex").slice(0, 16)
}

function keyBytesOf(value) {
  if (!(value instanceof Uint8Array) || value.byteLength !== KEY_LENGTH) refuse("recovery key material must be 32 bytes")
  return new Uint8Array(value)
}

function assertPrivateParent(path) {
  const parent = dirname(path)
  const stat = lstatSync(parent, { throwIfNoEntry: false })
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.() ||
    (stat.mode & 0o077) !== 0) refuse("recovery key file is unavailable or unsafe")
}

/** Write a recovery key file in a separate private root; returns only a safe summary and fingerprint. */
export function writeSyntheticRecoveryKeyFile(path, keyBytes = crypto.getRandomValues(new Uint8Array(KEY_LENGTH))) {
  if (typeof path !== "string" || path.length === 0) refuse("recovery key file path is required")
  assertPrivateParent(path)
  const material = keyBytesOf(keyBytes)
  const fingerprint = fingerprintOf(material)
  const body = JSON.stringify({
    format: KEY_ENVELOPE_FORMATS.recoveryKeyFile, version: 1, key: encodeBase64(material),
  })
  material.fill(0)
  try {
    writeFileSync(path, `${body}\n`, { flag: "wx", mode: 0o600 })
  } catch {
    refuse("recovery key file could not be written")
  }
  return { status: "written", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL, fingerprint }
}

function readRecoveryKeyFile(path) {
  if (typeof path !== "string" || path.length === 0) refuse("recovery key file path is required")
  assertPrivateParent(path)
  let fd
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    refuse("recovery key file is unavailable or unsafe")
  }
  let text
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 4096) {
      refuse("recovery key file is unavailable or unsafe")
    }
    try { text = readFileSync(fd, "utf8") } catch { refuse("recovery key file is malformed") }
  } finally {
    closeSync(fd)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    refuse("recovery key file is malformed")
  }
  exact(parsed, ["format", "version", "key"], "recovery key file")
  literal(parsed.format, KEY_ENVELOPE_FORMATS.recoveryKeyFile, "recovery key file format")
  literal(parsed.version, 1, "recovery key file version")
  const bytes = decodeCanonicalBase64(parsed.key, "recovery key file key", KEY_LENGTH)
  if (bytes.byteLength !== KEY_LENGTH) refuse("recovery key file key has an unsupported length")
  return bytes
}

/** Open a B-side unwrap/wrap capability over a private recovery key file. Raw bytes stay in closure. */
export async function openRecoveryKeyCustody(path) {
  const bytes = readRecoveryKeyFile(path)
  const fingerprint = fingerprintOf(bytes)
  let key
  try {
    key = await crypto.subtle.importKey("raw", bytes, { name: "AES-GCM" }, false, ["wrapKey", "unwrapKey"])
  } catch {
    refuse("recovery key file key could not be imported")
  } finally {
    bytes.fill(0)
  }
  async function wrapDataKey(dataKey, aad) {
    return wrapArchiveDataKeyWithKey(dataKey, key, aad)
  }
  async function unwrapDataKey(wrap, aad, usages = ["decrypt"]) {
    return unwrapArchiveDataKeyWithKey(wrap, key, aad, usages)
  }
  function summary() {
    return {
      status: "ready", synthetic: true, label: KEY_ENVELOPE_SYNTHETIC_LABEL,
      kind: "synthetic-fixture-recovery-key", fingerprint,
    }
  }
  return Object.freeze({ wrapDataKey, unwrapDataKey, summary })
}

/** Give the key authority a wrap-only capability; unwrap and raw key material stay out of A. */
export function createRecoveryWrapPort(custody) {
  if (!custody || typeof custody.wrapDataKey !== "function") refuse("recovery key wrap capability is unavailable")
  return Object.freeze({
    wrapDataKey: (dataKey, aad) => custody.wrapDataKey(dataKey, aad),
  })
}
