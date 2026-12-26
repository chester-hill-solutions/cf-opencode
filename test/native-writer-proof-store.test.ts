import { env, runInDurableObject } from "cloudflare:test"
import { expect, it } from "vitest"
import { readNativeWriterProof, saveNativeWriterProof, type NativeWriterProofRef } from "../src/conversation/native-writer-proof-store"

function key(requestID: string, ref: NativeWriterProofRef, index: number) {
  return `nativeWriterProof:v1:${requestID}:${ref.sha256}:${index}`
}

function flipFirstByte(buffer: ArrayBuffer): ArrayBuffer {
  const bytes = new Uint8Array(buffer)
  const first = bytes.at(0)
  if (first === undefined) throw new Error("Expected a nonempty proof chunk")
  bytes[0] = first ^ 1
  return bytes.buffer
}

it("stores large proofs in immutable verified chunks and tolerates same-content retries", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-proof-large"), async (_, runtime) => {
    const requestID = crypto.randomUUID()
    const proof = { output: "binary-rendering-" + "x".repeat(220 * 1024), edits: [{ path: "large.bin", data: [0, 127, 255] }] }
    const [first, concurrent] = await Promise.all([
      saveNativeWriterProof(runtime.storage, requestID, proof),
      saveNativeWriterProof(runtime.storage, requestID, proof),
    ])
    expect(first).toEqual(concurrent)
    expect(first.chunkCount).toBeGreaterThan(1)
    expect(first.byteLength).toBeGreaterThan(128 * 1024)
    expect(await readNativeWriterProof(runtime.storage, requestID, first)).toEqual(proof)
    expect(await saveNativeWriterProof(runtime.storage, requestID, proof)).toEqual(first)
    const firstChunkKey = key(requestID, first, 0)
    const portable = await runtime.storage.get<string>(firstChunkKey)
    expect(typeof portable).toBe("string")
    if (typeof portable !== "string") throw new Error("Expected portable proof chunk")
    const legacy = Uint8Array.from(atob(portable), character => character.charCodeAt(0))
    await runtime.storage.put(firstChunkKey, legacy.buffer)
    expect(await readNativeWriterProof(runtime.storage, requestID, first)).toEqual(proof)
  })
})

it("rejects missing, corrupt, tampered, and cross-request proof references", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-proof-corrupt"), async (_, runtime) => {
    const requestID = crypto.randomUUID()
    const otherRequestID = crypto.randomUUID()
    const ref = await saveNativeWriterProof(runtime.storage, requestID, { proof: "y".repeat(80 * 1024) })
    await expect(readNativeWriterProof(runtime.storage, otherRequestID, ref)).rejects.toThrow("reference")

    const badDigest = { ...ref, sha256: "0".repeat(64) }
    await expect(readNativeWriterProof(runtime.storage, requestID, badDigest)).rejects.toThrow("incomplete or corrupt")
    await expect(readNativeWriterProof(runtime.storage, requestID, { ...ref, byteLength: ref.byteLength - 1 })).rejects.toThrow("incomplete or corrupt")

    await runtime.storage.delete(key(requestID, ref, 1))
    await expect(readNativeWriterProof(runtime.storage, requestID, ref)).rejects.toThrow("incomplete or corrupt")

    const replacement = await saveNativeWriterProof(runtime.storage, requestID, { proof: "z".repeat(80 * 1024) })
    const firstChunkKey = key(requestID, replacement, 0)
    const existingChunk = await runtime.storage.get<string>(firstChunkKey)
    expect(typeof existingChunk).toBe("string")
    if (typeof existingChunk !== "string") throw new Error("Proof chunk is missing")
    const decoded = Uint8Array.from(atob(existingChunk), character => character.charCodeAt(0))
    await runtime.storage.put(firstChunkKey, flipFirstByte(decoded.buffer))
    await expect(readNativeWriterProof(runtime.storage, requestID, replacement)).rejects.toThrow("digest mismatch")
    await expect(saveNativeWriterProof(runtime.storage, requestID, { proof: "z".repeat(80 * 1024) })).rejects.toThrow("Conflicting")
  })
})

it("rejects oversized and non-serializable submissions before writing", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-proof-bounds"), async (_, runtime) => {
    const requestID = crypto.randomUUID()
    await expect(saveNativeWriterProof(runtime.storage, requestID, "x".repeat(6 * 1024 * 1024))).rejects.toThrow("storage limit")
    const circular: { self?: unknown } = {}
    circular.self = circular
    await expect(saveNativeWriterProof(runtime.storage, requestID, circular)).rejects.toThrow("serializable")
    expect((await runtime.storage.list({ prefix: "nativeWriterProof:v1:" })).size).toBe(0)
  })
})

it("validates the request before serialization and verifies every write", async () => {
  const requestID = crypto.randomUUID()
  const storage = {
    async get() { return undefined },
    async put() {},
    async delete() { return false },
  }
  let serialized = false
  const proof = { toJSON() { serialized = true; return 1 } }
  await expect(saveNativeWriterProof(storage, "invalid", proof)).rejects.toThrow("Invalid native writer proof request")
  expect(serialized).toBe(false)
  await expect(saveNativeWriterProof(storage, requestID, undefined)).rejects.toThrow("not serializable")
  await expect(saveNativeWriterProof(storage, requestID, proof)).rejects.toThrow("not durably stored")
})

it("splits encoded bytes at the exact boundary and reassembles a split UTF-8 character", async () => {
  await runInDurableObject(env.CONVERSATION.getByName("native-writer-proof-boundary"), async (_, runtime) => {
    const requestID = crypto.randomUUID()
    const prefix = "a".repeat(49150)
    const exact = await saveNativeWriterProof(runtime.storage, requestID, prefix)
    expect(exact).toMatchObject({ byteLength: 49152, chunkCount: 1 })
    const proof = prefix + "é"
    const split = await saveNativeWriterProof(runtime.storage, requestID, proof)
    expect(split).toMatchObject({ byteLength: 49154, chunkCount: 2 })
    expect(await runtime.storage.get(key(requestID, split, 1))).toBe(btoa("\xa9\""))
    expect(await readNativeWriterProof(runtime.storage, requestID, split)).toBe(proof)
  })
})
