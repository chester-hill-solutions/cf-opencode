/**
 * WebAssembly host for the Blood backend: loads blood/backend/aboiteau_backend.wasm,
 * owns the reusable input/output scratch region and exposes the raw ABI helpers.
 * See docs/blood-backend.md.
 */
/// <reference path="./wasm-module.d.ts" />
import wasmModuleImport from "../../blood/backend/aboiteau_backend.wasm"
import type { BloodExports } from "./wasm-exports.js"
export type { BloodExports } from "./wasm-exports.js"

// Match the wire schemas' Unicode lengths without loading Zod in the
// dependency-free controller or copying private strings into Wasm.
export function codePointLength(text: string) {
  let count = 0
  for (const _ of text) count++
  return count
}

export class BloodRefusalError extends Error {
  constructor(readonly code: number) {
    super(`Blood backend refused the call (${code})`)
    this.name = "BloodRefusalError"
  }
}


const wasmModule: unknown = wasmModuleImport

function isBunRuntime(): boolean {
  return typeof process !== "undefined" && typeof process.versions === "object" &&
    process.versions !== null && "bun" in process.versions
}

/** Read the wasm bytes when the host gives a path or URL instead of a Module. */
async function readWasmBytes(source: string): Promise<ArrayBuffer> {
  const location = isBunRuntime() && source.startsWith("/") ? `file://${source}` : source
  const response = await fetch(location)
  if (!response.ok) throw new Error(`Blood backend: cannot load the WebAssembly module (${response.status})`)
  return response.arrayBuffer()
}

type InstantiateFromBytes = (
  source: ArrayBuffer,
  imports?: Record<string, Record<string, unknown>>,
) => Promise<{ instance: WebAssembly.Instance; module: WebAssembly.Module }>

async function instantiate() {
  if (wasmModule instanceof WebAssembly.Module) {
    return { module: wasmModule, instance: await WebAssembly.instantiate(wasmModule, {}) }
  }
  const bytes = await readWasmBytes(String(wasmModule))
  // @cloudflare/workers-types declares only the Module overload; Bun and the
  // browser take an ArrayBuffer and resolve to { module, instance }.
  const rawInstantiate: unknown = Reflect.get(WebAssembly, "instantiate")
  const instantiateBytes = rawInstantiate as InstantiateFromBytes
  return instantiateBytes(bytes, {})
}

const { instance, module: compiled } = await instantiate()
export const wasm = instance.exports as BloodExports
wasm.__wasm_call_ctors()

const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })

let inputPointer = 0
let inputCapacity = 0
let outputPointer = 0
let outputCapacity = 0

growInput(1024)
growOutput(4096)

function growInput(needed: number): number {
  if (needed <= inputCapacity) return inputPointer
  if (inputPointer !== 0) wasm.blood_free(inputPointer, inputCapacity)
  const next = Math.max(1024, inputCapacity * 2, needed)
  inputPointer = wasm.blood_alloc(next, 1) >>> 0
  if (inputPointer === 0) throw new Error("Blood backend: input allocation failed")
  inputCapacity = next
  return inputPointer
}

function growOutput(needed: number): number {
  if (needed <= outputCapacity) return outputPointer
  if (outputPointer !== 0) wasm.blood_free(outputPointer, outputCapacity)
  const next = Math.max(4096, outputCapacity * 2, needed)
  outputPointer = wasm.blood_alloc(next, 1) >>> 0
  if (outputPointer === 0) throw new Error("Blood backend: output allocation failed")
  outputCapacity = next
  return outputPointer
}

export function writeBytes(source: Uint8Array): { pointer: number; length: number } {
  const pointer = growInput(source.byteLength)
  if (source.byteLength > 0) new Uint8Array(wasm.memory.buffer, pointer, source.byteLength).set(source)
  return { pointer, length: source.byteLength }
}

/** Preserve the Wasm JSON decoder's treatment of lone UTF-16 surrogates
 * when restoring a host-only field to an otherwise decoded result. */
export function scalarText(value: string): string {
  return value.replace(/\p{Surrogate}/gu, "\uFFFD")
}

export function writeText(text: string): { pointer: number; length: number } {
  return writeBytes(encoder.encode(text))
}

/** Writes both byte strings into one grown input region so neither pointer is freed. */
export function writeBytesPair(first: Uint8Array, second: Uint8Array): {
  firstPointer: number
  firstLength: number
  secondPointer: number
  secondLength: number
} {
  const pointer = growInput(first.byteLength + second.byteLength)
  const view = new Uint8Array(wasm.memory.buffer)
  view.set(first, pointer)
  view.set(second, pointer + first.byteLength)
  return {
    firstPointer: pointer,
    firstLength: first.byteLength,
    secondPointer: pointer + first.byteLength,
    secondLength: second.byteLength,
  }
}

/** Writes both strings into one grown input region so neither pointer is freed. */
export function writePair(first: string, second: string): {
  firstPointer: number
  firstLength: number
  secondPointer: number
  secondLength: number
} {
  return writeBytesPair(encoder.encode(first), encoder.encode(second))
}

/** Writes three strings into one grown input region so no earlier pointer is freed. */
export function writeTriple(first: string, second: string, third: string): {
  firstPointer: number
  firstLength: number
  secondPointer: number
  secondLength: number
  thirdPointer: number
  thirdLength: number
} {
  const a = encoder.encode(first)
  const b = encoder.encode(second)
  const c = encoder.encode(third)
  const pointer = growInput(a.byteLength + b.byteLength + c.byteLength)
  const view = new Uint8Array(wasm.memory.buffer)
  view.set(a, pointer)
  view.set(b, pointer + a.byteLength)
  view.set(c, pointer + a.byteLength + b.byteLength)
  return {
    firstPointer: pointer,
    firstLength: a.byteLength,
    secondPointer: pointer + a.byteLength,
    secondLength: b.byteLength,
    thirdPointer: pointer + a.byteLength + b.byteLength,
    thirdLength: c.byteLength,
  }
}

/** UTF-8 encode a string for exports that need raw slice inputs. */
export function encodeText(text: string): Uint8Array {
  return encoder.encode(text)
}

function readText(pointer: number, length: number): string {
  return decoder.decode(new Uint8Array(wasm.memory.buffer, pointer, length))
}

/** Calls an export that writes text into the shared output buffer. */
export function callOut(invoke: (out: number, outLength: number) => number): string {
  for (;;) {
    growOutput(outputCapacity)
    const written = invoke(outputPointer, outputCapacity)
    if (written >= 0) return readText(outputPointer, written)
    if (written !== -1) throw new BloodRefusalError(written)
    growOutput(outputCapacity * 2)
  }
}

/** Calls an export that writes text into the shared output buffer from one text input. */
export function callText(invoke: (input: number, length: number, out: number, outLength: number) => number, text: string): string {
  const input = writeText(text)
  return callOut((out, outLength) => invoke(input.pointer, input.length, out, outLength))
}

export function bool(value: number): boolean {
  return value !== 0
}

/** Calls a JSON-in/JSON-out Blood export and decodes its JSON response. */
export function callJson<T>(
  input: unknown,
  invoke: (input: number, length: number, out: number, outLength: number) => number,
): T {
  return JSON.parse(callText(invoke, jsonForBlood(input))) as T
}


/** JSON for Blood, keeping non-finite numbers visible instead of turning them into null. */
export function jsonForBlood(value: unknown): string {
  return JSON.stringify(value, (_key: string, item: unknown) =>
    typeof item === "number" && !Number.isFinite(item) ? { __aboiteauNonFiniteNumber__: true } : item) ?? "null"
}

// Form decoding and response redaction can copy credentials into parser
// allocations. Reuse the compiled module, but never reuse that instance.
// Wipe all pages, including grown memory, on success, refusal or trap.
export function isolatedJson<T>(
  input: unknown,
  select: (instance: BloodExports) => (p: number, n: number, out: number, capacity: number) => number,
): T {
  const source = encoder.encode(jsonForBlood(input))
  const local = new WebAssembly.Instance(compiled, {}).exports as BloodExports
  try {
    local.__wasm_call_ctors()
    const invoke = select(local)
    const pointer = local.blood_alloc(source.length, 1)
    if (!pointer) throw new Error("Blood backend: input allocation failed")
    new Uint8Array(local.memory.buffer, pointer, source.length).set(source)
    for (let capacity = 4096; ; capacity *= 2) {
      const out = local.blood_alloc(capacity, 1)
      if (!out) throw new Error("Blood backend: output allocation failed")
      const written = invoke(pointer, source.length, out, capacity)
      if (written >= 0) return JSON.parse(decoder.decode(new Uint8Array(local.memory.buffer, out, written))) as T
      if (written !== -1) throw new BloodRefusalError(written)
      local.blood_free(out, capacity)
    }
  } finally {
    source.fill(0)
    new Uint8Array(local.memory.buffer).fill(0)
  }
}
