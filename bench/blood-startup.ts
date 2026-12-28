// bun bench/blood-startup.ts [local.wasm] — one startup sample per fresh Bun process.
// OS file cache is uncontrolled. Synchronous Bun timings exclude process startup
// and do not model Workers' precompiled bindings. Memory is linear capacity, not RSS.
import { readFileSync } from "node:fs"
import { gzipSync } from "node:zlib"
import type { BloodExports } from "../src/blood/wasm-exports"

// After engine validation, count complete sections including id and length.
// scripts/blood-abi.ts keeps its cursor private and compiles again for ABI checks.
function sectionBytes(bytes: Uint8Array) {
  const names = ["custom", "type", "import", "function", "table", "memory", "global",
    "export", "start", "element", "code", "data", "dataCount", "tag"]
  const sizes: Record<string, number> = { header: 8 }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let pos = 8
  while (pos < bytes.length) {
    const start = pos
    const id = view.getUint8(pos++)
    const name = names[id] ?? `section${id}`
    let length = 0
    for (let shift = 0; ; shift += 7) {
      const byte = view.getUint8(pos++)
      length += (byte & 127) * 2 ** shift
      if (byte < 128) break
    }
    pos += length
    sizes[name] = (sizes[name] ?? 0) + pos - start
  }
  return sizes
}

const path = process.argv[2] ?? new URL("../blood/backend/aboiteau_backend.wasm", import.meta.url)
const source = new TextEncoder().encode('{"meta":{"changes":3}}')
const decoder = new TextDecoder()
const now = () => performance.now()
const start = now()
const bytes = readFileSync(path)
const read = now()
const compiled = new WebAssembly.Module(bytes)
const built = now()
const wasm = new WebAssembly.Instance(compiled, {}).exports as BloodExports
const instantiated = now()
const initial = wasm.memory.buffer.byteLength
const ctorStart = now()
wasm.__wasm_call_ctors()
const initialized = now()
const afterCtors = wasm.memory.buffer.byteLength

// Mirror runtime.ts scratch reservations; time the synthetic changed_rows JSON
// round trip from pre-encoded input separately from one-time buffer setup.
const setup = now()
const input = wasm.blood_alloc(1024, 1) >>> 0
const output = wasm.blood_alloc(4096, 1) >>> 0
if (!input || !output) throw new Error("Blood scratch allocation failed")
const ready = now()
function call() {
  new Uint8Array(wasm.memory.buffer, input, source.length).set(source)
  const length = wasm.changed_rows(input, source.length, output, 4096)
  if (length < 0 || length > 4096) throw new Error(`changed_rows returned ${length}`)
  const text = decoder.decode(new Uint8Array(wasm.memory.buffer, output, length))
  if (JSON.parse(text).changes !== 3) throw new Error("Unexpected changed_rows result")
}
call()
const first = now()
const afterFirst = wasm.memory.buffer.byteLength

function medianUs(run: () => void, count: number) {
  const samples = []
  for (let round = 0; round < 9; round++) {
    const begin = now()
    for (let i = 0; i < count; i++) run()
    samples.push((now() - begin) * 1000 / count)
  }
  return samples.sort((a, b) => a - b)[4]
}

for (let i = 0; i < 1000; i++) call()
const afterWarmup = wasm.memory.buffer.byteLength
const reusedInstanceCall = medianUs(call, 2000)
const afterWarmCalls = wasm.memory.buffer.byteLength
const freshInstanceAndCtors = medianUs(() => {
  const local = new WebAssembly.Instance(compiled, {}).exports as BloodExports
  local.__wasm_call_ctors()
}, 1)

console.log(JSON.stringify({
  bun: Bun.version, platform: process.platform, arch: process.arch,
  artifact: {
    bytes: bytes.length, gzipBytes: gzipSync(bytes).length, sectionBytes: sectionBytes(bytes),
    exports: WebAssembly.Module.exports(compiled).length,
  },
  firstProcessSampleMs: {
    fileRead: read - start, compile: built - read, instantiate: instantiated - built,
    constructors: initialized - ctorStart, scratch: ready - setup,
    changedRows: first - ready, readThroughFirstCall: first - start,
  },
  warmMedianUs: { reusedInstanceCall, freshInstanceAndCtors },
  linearMemoryBytes: { initial, afterCtors, afterFirst, afterWarmup, afterWarmCalls },
}, null, 2))
