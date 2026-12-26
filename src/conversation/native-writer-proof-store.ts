import { baseBackend } from "../blood/api-base.js"
import { nativeWriterProofStore as policy } from "../blood/api-native-writer-proof-store.js"
import type { KeyValueStorage } from "../state"

export interface NativeWriterProofRef {
  schemaVersion: 1
  requestID: string
  sha256: string
  byteLength: number
  chunkCount: number
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, "0")).join("")
}

async function digest(bytes: Uint8Array): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", bytes.slice()))
}

type ParseRefResult =
  | { ok: true; ref: NativeWriterProofRef }
  | { ok: false; error: string }

function parseRef(requestID: string, value: unknown): NativeWriterProofRef {
  const result = baseBackend.nativeWriterProofParseRef<ParseRefResult>({ requestID, value: value ?? null })
  if (!result.ok) throw new Error(result.error)
  return result.ref
}

function bytesValue(value: unknown): Uint8Array | undefined {
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (value instanceof Uint8Array) return value
  if (typeof value === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    try {
      const binary = atob(value)
      const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
      if (btoa(binary) === value) return bytes
    } catch { return undefined }
  }
  return undefined
}

function base64(bytes: Uint8Array): string {
  let binary = ""
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, offset) => byte === right[offset])
}

function serializeProof(proof: unknown): Uint8Array {
  let serialized: string | undefined
  try { serialized = JSON.stringify(proof) } catch { serialized = undefined }
  const bytes = new TextEncoder().encode(serialized)
  policy({ op: "size", byteLength: serialized === undefined ? undefined : bytes.byteLength })
  return bytes
}

async function storeChunk(storage: KeyValueStorage, key: string, chunk: Uint8Array): Promise<void> {
  const existing = bytesValue(await storage.get(key))
  const { put } = policy({ op: "existing", passed: existing ? sameBytes(existing, chunk) : null })
  if (!put) return
  await storage.put(key, base64(chunk))
  const stored = bytesValue(await storage.get(key))
  policy({ op: "stored", passed: !!stored && sameBytes(stored, chunk) })
}

/** Save serialized verified proof bytes in immutable, content-addressed per-request chunks. */
export async function saveNativeWriterProof(
  storage: KeyValueStorage,
  requestID: string,
  proof: unknown,
): Promise<NativeWriterProofRef> {
  policy({ op: "request", id: requestID })
  const bytes = serializeProof(proof)
  const sha256 = await digest(bytes)
  const { ref, chunks } = policy({ op: "plan", requestID, sha256, byteLength: bytes.byteLength })
  await Promise.all(chunks.map(({ key, start, end }) => storeChunk(storage, key, bytes.slice(start, end))))
  return ref
}

/** Read only complete content matching the exact request-scoped reference and digest. */
export async function readNativeWriterProof(
  storage: KeyValueStorage,
  requestID: string,
  value: unknown,
): Promise<unknown> {
  const ref = parseRef(requestID, value)
  const { byteLength, sha256 } = ref
  const { chunks } = policy({ op: "plan", requestID: ref.requestID, sha256, byteLength })
  const values = await Promise.all(chunks.map(({ key }) => storage.get(key)))
  const parts: Uint8Array[] = []
  for (const [index, { start, end }] of chunks.entries()) {
    const chunk = bytesValue(values[index])
    // Stop decoding at the first mismatch against the planned byte range.
    parts.push(chunk ?? new Uint8Array())
    if (!chunk || chunk.byteLength !== end - start) break
  }
  policy({ op: "chunks", byteLength, lengths: parts.map(part => part.byteLength) })
  const bytes = new Uint8Array(byteLength)
  let offset = 0
  for (const part of parts) { bytes.set(part, offset); offset += part.byteLength }
  policy({ op: "digest", passed: await digest(bytes) === sha256 })
  let text: string
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes) }
  catch (error) { policy({ op: "decode", passed: false }); throw error }
  try { return JSON.parse(text) }
  catch (error) { policy({ op: "parse", passed: false }); throw error }
}
