/** bun bench/blood-runtime.ts — synthetic inputs only; no network or storage. */
import { callJson, wasm, writePair, writeText, writeTriple } from "../src/blood/runtime"
import { turnsBackend } from "../src/blood/api-turns"

const row = { meta: { changes: 1 } }
const agent = { tenantID: "demo", agentID: "main" }
const key = "tenant:demo:agent:main:C123:1710000000.000123"
const mixed = "é / 東京 / 🦀".repeat(32)
const large = "a".repeat(65536)
const bytes = () => wasm.memory.buffer.byteLength
let checksum = 0

function measure(label: string, run: () => number, count = 20_000) {
  const before = bytes()
  for (let i = 0; i < count / 5; i++) checksum += run()
  const warm = bytes()
  const samples: number[] = []
  for (let round = 0; round < 9; round++) {
    const start = performance.now()
    for (let i = 0; i < count; i++) checksum += run()
    samples.push((performance.now() - start) * 1000 / count)
  }
  samples.sort((a, b) => a - b)
  console.log(label, { medianUs: samples[4], warmupBytes: warm - before, steadyGrowthBytes: bytes() - warm })
}

console.log({ bun: Bun.version, arch: process.arch, initialWasmBytes: bytes() })
measure("key", () => writeText(key).length)
measure("pair", () => writePair(key, "turn-1").secondLength)
measure("triple", () => writeTriple("https:", key, "turn-1").thirdLength)
measure("UTF-8", () => writeText(mixed).length)
measure("64 KiB", () => writeText(large).length, 500)
measure("D1 projection", () => turnsBackend.changedRows(row))
measure("JSON round trip", () => callJson<{ changes: number }>(row, wasm.changed_rows).changes)
measure("tenant prefix", () => turnsBackend.agentKeyPrefix(agent).length)
measure("turn URL", () => turnsBackend.workTurnURL("https:", "https://example.com", key, "turn-1")?.length ?? 0)
console.log({ checksum, finalWasmBytes: bytes() })
