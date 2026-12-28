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

const input = { pointer: 0, capacity: 0 }
const output = { pointer: 0, capacity: 0 }

function reserve(region: typeof input, needed: number) {
  if (needed <= region.capacity && region.pointer) return region.pointer
  const name = region === input ? "input" : "output"
  const next = Math.max(region === input ? 1024 : 4096, region.capacity * 2, needed)
  // Reject before narrowing to wasm32 or freeing the still usable region.
  if (next > 0xffff_ffff) throw new RangeError(`Blood backend: ${name} allocation failed`)
  if (region.pointer) wasm.blood_free(region.pointer, region.capacity)
  region.pointer = 0
  region.capacity = 0
  const pointer = wasm.blood_alloc(next, 1) >>> 0
  if (!pointer) throw new Error(`Blood backend: ${name} allocation failed`)
  region.pointer = pointer
  region.capacity = next
  return pointer
}

reserve(input, 1024)
reserve(output, 4096)

export function writeBytes(source: Uint8Array): { pointer: number; length: number } {
  const pointer = reserve(input, source.byteLength)
  if (source.byteLength > 0) new Uint8Array(wasm.memory.buffer, pointer, source.byteLength).set(source)
  return { pointer, length: source.byteLength }
}

/** Preserve the Wasm JSON decoder's treatment of lone UTF-16 surrogates
 * when restoring a host-only field to an otherwise decoded result. */
export function scalarText(value: string): string {
  return value.replace(/\p{Surrogate}/gu, "\uFFFD")
}

// A Wasm call can detach every view, even when the scratch pointer is unchanged.
// Reserve all fields before writing the first one. Three bytes per UTF-16 unit
// is an upper bound; count exactly on the slow path to avoid oversized growth.
let inputView: Uint8Array | undefined

function textBytes(text: string) {
  if (typeof Buffer !== "undefined") return Buffer.byteLength(text)
  const bytes = encoder.encode(text)
  bytes.fill(0)
  return bytes.length
}

function reserveText(a: string, b = "", c = "", d = "") {
  if (!input.pointer || (a.length + b.length + c.length + d.length) * 3 > input.capacity) {
    reserve(input, textBytes(a) + textBytes(b) + textBytes(c) + textBytes(d))
  }
  return currentView()
}

function currentView() {
  if (!inputView || inputView.buffer !== wasm.memory.buffer || inputView.byteOffset !== input.pointer ||
      inputView.byteLength !== input.capacity) {
    inputView = new Uint8Array(wasm.memory.buffer, input.pointer, input.capacity)
  }
  return inputView
}

function put(view: Uint8Array, text: string, offset = 0): number {
  const result = encoder.encodeInto(text, offset ? view.subarray(offset) : view)
  if (result.read !== text.length) throw new RangeError("Blood backend: incomplete UTF-8 input")
  return result.written
}

export function writeText(text: string): { pointer: number; length: number } {
  if (typeof text !== "string") return writeBytes(encoder.encode(text))
  // A single field can try the existing space without a UTF-8 sizing pass.
  if (input.pointer && text.length <= input.capacity) {
    const { read, written } = encoder.encodeInto(text, currentView())
    if (read === text.length) return { pointer: input.pointer, length: written }
  }
  const pointer = reserve(input, textBytes(text))
  return { pointer, length: put(currentView(), text) }
}

/** Writes both byte strings into one grown input region so neither pointer is freed. */
export function writeBytesPair(first: Uint8Array, second: Uint8Array): {
  firstPointer: number
  firstLength: number
  secondPointer: number
  secondLength: number
} {
  const pointer = reserve(input, first.byteLength + second.byteLength)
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
export function writePair(first: string, second: string) {
  if (typeof first !== "string" || typeof second !== "string") return writeBytesPair(encoder.encode(first), encoder.encode(second))
  const view = reserveText(first, second)
  const firstLength = put(view, first)
  return {
    firstPointer: input.pointer, firstLength,
    secondPointer: input.pointer + firstLength, secondLength: put(view, second, firstLength),
  }
}

export function writeTriple(first: string, second: string, third: string) {
  const view = reserveText(first, second, third)
  const firstLength = put(view, first)
  const secondLength = put(view, second, firstLength)
  const offset = firstLength + secondLength
  return {
    firstPointer: input.pointer, firstLength,
    secondPointer: input.pointer + firstLength, secondLength,
    thirdPointer: input.pointer + offset, thirdLength: put(view, third, offset),
  }
}

export function writeQuad(a: string, b: string, c: string, d: string) {
  const view = reserveText(a, b, c, d)
  const n = put(view, a)
  const m = put(view, b, n)
  const k = put(view, c, n + m)
  const last = n + m + k
  return {
    firstPointer: input.pointer, firstLength: n,
    secondPointer: input.pointer + n, secondLength: m,
    thirdPointer: input.pointer + n + m, thirdLength: k,
    fourthPointer: input.pointer + last, fourthLength: put(view, d, last),
  }
}

/** UTF-8 encode a string for exports that need raw slice inputs. */
export function encodeText(text: string): Uint8Array {
  return encoder.encode(text)
}

function readText(memory: WebAssembly.Memory, pointer: number, length: number, capacity: number): string {
  if (!Number.isInteger(length) || length > capacity) throw new RangeError("Blood backend: output exceeds capacity")
  return decoder.decode(new Uint8Array(memory.buffer, pointer, length))
}

/** Calls an export that writes text into the shared output buffer. */
export function callOut(invoke: (out: number, outLength: number) => number): string {
  if (!output.pointer) reserve(output, 4096)
  for (;;) {
    const written = invoke(output.pointer, output.capacity)
    if (written >= 0) return readText(wasm.memory, output.pointer, written, output.capacity)
    if (written !== -1) throw new BloodRefusalError(written)
    reserve(output, output.capacity * 2)
  }
}

/** Calls an export that writes text into the shared output buffer from one text input. */
export function callText(invoke: (input: number, length: number, out: number, outLength: number) => number, text: string): string {
  const { pointer, length } = writeText(text)
  return callOut((out, outLength) => invoke(pointer, length, out, outLength))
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
  if (typeof value === "string") return JSON.stringify(value)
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
  const source = jsonForBlood(input)
  const length = textBytes(source)
  const local = new WebAssembly.Instance(compiled, {}).exports as BloodExports
  try {
    local.__wasm_call_ctors()
    const invoke = select(local)
    const pointer = local.blood_alloc(length, 1) >>> 0
    if (!pointer) throw new Error("Blood backend: input allocation failed")
    put(new Uint8Array(local.memory.buffer, pointer, length), source)
    for (let capacity = 4096; ; capacity *= 2) {
      if (capacity > 0xffff_ffff) throw new RangeError("Blood backend: output allocation failed")
      const out = local.blood_alloc(capacity, 1) >>> 0
      if (!out) throw new Error("Blood backend: output allocation failed")
      const written = invoke(pointer, length, out, capacity)
      if (written >= 0) return JSON.parse(readText(local.memory, out, written, capacity)) as T
      if (written !== -1) throw new BloodRefusalError(written)
      local.blood_free(out, capacity)
    }
  } finally {
    new Uint8Array(local.memory.buffer).fill(0)
  }
}
