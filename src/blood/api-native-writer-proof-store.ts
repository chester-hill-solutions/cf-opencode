import { callJson, wasm } from "./runtime.js"
import type { NativeWriterProofRef } from "../conversation/native-writer-proof-store.js"

type Plan = { ref: NativeWriterProofRef; chunks: { key: string; start: number; end: number }[] }
type Check =
  | { op: "request"; id: string }
  | { op: "size"; byteLength?: number }
  | { op: "chunks"; byteLength: number; lengths: number[] }
  | { op: "stored" | "digest" | "decode" | "parse"; passed: boolean }
type PlanInput = { op: "plan"; requestID: string; sha256: string; byteLength: number }
type Existing = { op: "existing"; passed: boolean | null }

type Result<T> = T extends PlanInput ? Plan : T extends Existing ? { put: boolean } : unknown

export function nativeWriterProofStore<T extends Check | PlanInput | Existing>(input: T): Result<T> {
  const result = callJson<({ ok: true } & Result<T>) | { ok: false; error: string }>(input, wasm.native_writer_proof_store)
  if (!result.ok) throw new Error(result.error)
  return result
}
