import { CHECK_UUID } from "../workspace-check-dispatch"
import type { KeyValueStorage } from "../state"

const PREFIX = "nativeWriterProof:v1:"
const CHUNK_BYTES = 48 * 1024
const MAX_PROOF_BYTES = 6 * 1024 * 1024
const HASH = /^[a-f0-9]{64}$/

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

function chunkKey(requestID: string, sha256: string, index: number): string {
  return `${PREFIX}${requestID}:${sha256}:${index}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isProofSize(byteLength: unknown, chunkCount: unknown): boolean {
  return typeof byteLength === "number" && Number.isSafeInteger(byteLength) && byteLength >= 1 && byteLength <= MAX_PROOF_BYTES &&
    typeof chunkCount === "number" && Number.isSafeInteger(chunkCount) && chunkCount === Math.ceil(byteLength / CHUNK_BYTES)
}

function isProofRef(value: unknown, requestID: string): value is NativeWriterProofRef {
  if (!isRecord(value) || Object.keys(value).length !== 5) return false
  const { schemaVersion, requestID: storedID, sha256, byteLength, chunkCount } = value
  return schemaVersion === 1 && storedID === requestID && typeof sha256 === "string" && HASH.test(sha256) &&
    isProofSize(byteLength, chunkCount)
}

function parseRef(requestID: string, value: unknown): NativeWriterProofRef {
  if (!CHECK_UUID.test(requestID) || !isProofRef(value, requestID)) throw new Error("Invalid native writer proof reference")
  return value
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
  try { serialized = JSON.stringify(proof) } catch { throw new Error("Native writer proof is not serializable") }
  if (typeof serialized !== "string") throw new Error("Native writer proof is not serializable")
  const bytes = new TextEncoder().encode(serialized)
  if (bytes.byteLength < 1 || bytes.byteLength > MAX_PROOF_BYTES) throw new Error("Native writer proof exceeds its storage limit")
  return bytes
}

async function storeChunk(storage: KeyValueStorage, input: {
  requestID: string; sha256: string; index: number; chunk: Uint8Array
}): Promise<void> {
  const { requestID, sha256, index, chunk } = input
  const key = chunkKey(requestID, sha256, index)
  const existing = bytesValue(await storage.get(key))
  if (existing) {
    if (!sameBytes(existing, chunk)) throw new Error("Conflicting native writer proof chunk")
    return
  }
  await storage.put(key, base64(chunk))
  const stored = bytesValue(await storage.get(key))
  if (!stored || !sameBytes(stored, chunk)) throw new Error("Native writer proof chunk was not durably stored")
}

async function storeChunks(storage: KeyValueStorage, requestID: string, sha256: string, bytes: Uint8Array): Promise<number> {
  const chunkCount = Math.ceil(bytes.byteLength / CHUNK_BYTES)
  const writes = Array.from({ length: chunkCount }, (_, index) => {
    const start = index * CHUNK_BYTES
    const chunk = bytes.slice(start, Math.min(start + CHUNK_BYTES, bytes.byteLength))
    return storeChunk(storage, { requestID, sha256, index, chunk })
  })
  await Promise.all(writes)
  return chunkCount
}

/** Save serialized verified proof bytes in immutable, content-addressed per-request chunks. */
export async function saveNativeWriterProof(
  storage: KeyValueStorage,
  requestID: string,
  proof: unknown,
): Promise<NativeWriterProofRef> {
  if (!CHECK_UUID.test(requestID)) throw new Error("Invalid native writer proof request")
  const bytes = serializeProof(proof)
  const sha256 = await digest(bytes)
  const chunkCount = await storeChunks(storage, requestID, sha256, bytes)
  return { schemaVersion: 1, requestID, sha256, byteLength: bytes.byteLength, chunkCount }
}

async function readChunks(storage: KeyValueStorage, ref: NativeWriterProofRef): Promise<Uint8Array[]> {
  const reads = Array.from({ length: ref.chunkCount }, (_, index) => storage.get(chunkKey(ref.requestID, ref.sha256, index)))
  const values = await Promise.all(reads)
  return values.map((value, index) => {
    const chunk = bytesValue(value)
    const expectedLength = Math.min(CHUNK_BYTES, ref.byteLength - index * CHUNK_BYTES)
    if (!chunk || chunk.byteLength !== expectedLength) throw new Error("Native writer proof is incomplete or corrupt")
    return chunk
  })
}

/** Read only complete content matching the exact request-scoped reference and digest. */
export async function readNativeWriterProof(
  storage: KeyValueStorage,
  requestID: string,
  value: unknown,
): Promise<unknown> {
  const ref = parseRef(requestID, value)
  const chunks = await readChunks(storage, ref)
  const length = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  if (length !== ref.byteLength) throw new Error("Native writer proof length mismatch")
  const bytes = new Uint8Array(ref.byteLength)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  if (await digest(bytes) !== ref.sha256) throw new Error("Native writer proof digest mismatch")
  let text: string
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes) } catch { throw new Error("Native writer proof is not valid UTF-8") }
  try { return JSON.parse(text) } catch { throw new Error("Native writer proof is not valid JSON") }
}
