import assert from "node:assert/strict"
import { endianness } from "node:os"
import { increment, original } from "../compat/count"

export type Arm = "js" | "wasm"
export type Workload = "task" | "day"
export const byteLimit = 24 * 65536
const pages = byteLimit / 65536
export const digest = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex")

// Owned Wasm v1. One function (i32 byteLength) -> (), one fixed-size memory.
// All section lengths here fit in a single unsigned LEB128 byte.
function moduleBytes(body: number[]) {
  return Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    1, 5, 1, 96, 1, 127, 0, // type
    3, 2, 1, 0, // function
    5, 4, 1, 1, pages, pages,
    7, 16, 2, 3, 114, 117, 110, 0, 0, 6, 109, 101, 109, 111, 114, 121, 2, 0, // run, memory
    10, body.length + 4, 1, body.length + 2, 0, ...body, 11,
  ])
}

export const wasm = moduleBytes([
  0x03, 0x40, // loop
  0x20, 0, 0x41, 4, 0x6b, 0x22, 0, // cursor -= 4; keep store address
  0x20, 0, 0x28, 2, 0, 0x41, 1, 0x6a, 0x36, 2, 0, // *cursor = *cursor + 1
  0x20, 0, 0x0d, 0, 0x0b, // repeat while cursor != 0
])

function instantiate(module: WebAssembly.Module) {
  if (WebAssembly.Module.imports(module).length) throw new Error("Imports forbidden")
  return new WebAssembly.Instance(module).exports
}

export function prepare(arm: Arm) {
  if (arm === "js") return {
    compileMs: null, instantiateMs: null,
    execute(input: Uint32Array) {
      for (let i = input.length - 1; i >= 0; i--) input[i] = increment(input[i])
      return { output: input, copyInMs: 0, copyOutMs: 0 }
    },
  }
  const start = performance.now()
  const module = new WebAssembly.Module(wasm)
  const compiled = performance.now()
  const { memory, run } = instantiate(module)
  assert(memory instanceof WebAssembly.Memory && typeof run === "function")
  const buffer = memory.buffer
  return {
    compileMs: compiled - start, instantiateMs: performance.now() - compiled,
    execute(input: Uint32Array) {
      const start = performance.now()
      const frame = new Uint32Array(buffer, 0, input.length)
      frame.set(input)
      const copyInMs = performance.now() - start
      run(input.byteLength)
      const end = performance.now()
      const output = frame.slice()
      return { output, copyInMs, copyOutMs: performance.now() - end }
    },
  }
}

export function fixture(workload: Workload) {
  const encode = new TextEncoder()
  if (workload === "task") return { input: encode.encode(original), expected: encode.encode('{"count":42}\n') }
  // Minute-major request counters: 256 queues, one day. Include idle and burst periods.
  const values = new Uint32Array(1440 * 256)
  const expected = new Uint32Array(values.length)
  for (let i = 0; i < values.length; i++) {
    const minute = i >>> 8
    const queue = i & 255
    const value = minute < 360 ? 0 : (minute * 97 + queue * 31) % (minute % 60 ? 800 : 100000)
    values[i] = value
    expected[i] = value + 1
  }
  return { input: new Uint8Array(values.buffer), expected: new Uint8Array(expected.buffer) }
}

export function transform(engine: ReturnType<typeof prepare>, workload: Workload, input: Uint8Array, maxOutput = byteLimit) {
  if (endianness() !== "LE" || !input.length || input.length > byteLimit) throw new Error("Invalid frame")
  const counts = workload === "task" ? decodeTask(input) : decodeBatch(input)
  if (counts.includes(0xffffffff)) throw new Error("Count overflow")
  const { output, copyInMs, copyOutMs } = engine.execute(counts)
  const bytes = workload === "task"
    ? new TextEncoder().encode(JSON.stringify({ count: output[0] }) + "\n")
    : new Uint8Array(output.buffer)
  if (bytes.length > Math.min(byteLimit, maxOutput)) throw new Error("Output limit")
  return { bytes, copyInMs, copyOutMs }
}

function decodeTask(input: Uint8Array) {
  const { count } = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input))
  if (!Number.isInteger(count) || count < 0 || count > 0xffffffff) throw new Error("Invalid count")
  return Uint32Array.of(count)
}

function decodeBatch(input: Uint8Array) {
  if (input.length % 4) throw new Error("Unaligned frame")
  return new Uint32Array(new Uint8Array(input).buffer)
}

// Fixed probes only. No caller-supplied module, import object or path.
export function checkFaults() {
  const imported = new WebAssembly.Module(Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0,
    2, 10, 1, 1, 104, 4, 99, 97, 108, 108, 0, 0, // h.call
  ]))
  assert.throws(() => instantiate(imported), /Imports forbidden/)
  assert.throws(() => new WebAssembly.Instance(imported, {}), TypeError)
  const { run, memory } = instantiate(new WebAssembly.Module(wasm))
  assert(memory instanceof WebAssembly.Memory && typeof run === "function")
  assert.throws(() => memory.grow(1), RangeError)
  assert.throws(() => run(byteLimit + 4), WebAssembly.RuntimeError)
  const { input } = fixture("task")
  for (const arm of ["js", "wasm"] as const) {
    const engine = prepare(arm)
    assert.throws(() => transform(engine, "task", input, 1), /Output limit/)
    assert.throws(() => transform(engine, "day", new Uint8Array(byteLimit + 4)), /Invalid frame/)
  }
  return ["import-denied", "unresolved-import", "growth-denied", "out-of-bounds-trap", "output-limit", "input-limit"]
}

export function spin(arm: Arm) {
  const { run } = instantiate(new WebAssembly.Module(moduleBytes([0x03, 0x40, 0x0c, 0, 0x0b])))
  assert(typeof run === "function")
  process.send?.("ready")
  if (arm === "wasm") run(0)
  else for (;;) Math.sqrt(2)
}
