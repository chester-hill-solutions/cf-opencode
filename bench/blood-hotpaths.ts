/** Offline, fixed inputs. Run with bun bench/blood-hotpaths.ts. */
import assert from "node:assert/strict"
import { heapStats } from "bun:jsc"
import { callDecodedJson } from "../src/blood/stored-json"
import { createSseParser } from "../src/sse"
import { turnExecutionBackend as turn } from "../src/blood/api-turn-execution"
import { wasm, writeText } from "../src/blood/runtime"

const state = {
  phase: "running", sessionID: "session", turnID: "turn",
  queue: Array.from({ length: 16 }, (_, id) => ({ id, text: "q".repeat(1024) })),
}
const frame = "id: 1\nevent: assistant\ndata: synthetic test message\n\n"
const batch = frame.repeat(256)
const multiline = "data: synthetic test message\n".repeat(256) + "\n"
let messages = 0
const parse = createSseParser(() => { messages++ })
const bytes = () => wasm.memory.buffer.byteLength

function measure(label: string, count: number, run: () => void) {
  const samples: number[] = []
  for (let i = 0; i < 10; i++) {
    const start = performance.now()
    for (let j = 0; j < count; j++) run()
    if (i) samples.push((performance.now() - start) * 1000 / count)
  }
  console.log(JSON.stringify({ label, medianUs: samples.sort((a, b) => a - b)[4], count }))
}

console.log(JSON.stringify({ bun: Bun.version, arch: process.arch, stateBytes: JSON.stringify(state).length }))
measure("pump", 100, () => assert.equal(turn.turnExecutionPumpPhase({ state }).action, "observe"))
measure("tool", 100, () => assert(turn.turnExecutionObserveToolGate({
  state, sessionID: "session", settled: false, failurePresent: false, toolActivityPresent: true,
})))
measure("single", 2000, () => parse(frame))
measure("batch", 20, () => parse(batch))
measure("multiline", 20, () => parse(multiline))
assert.equal(messages, 10 * (2000 + 20 * 257))

const large = "x".repeat(1 << 20)
for (let epoch = 0; epoch < 6; epoch++) {
  for (let i = 0; i < 100; i++) {
    assert.equal(writeText(large).length, large.length)
    parse(frame)
    assert.equal(writeText("é").length, 2)
  }
  Bun.gc(true)
  console.log(JSON.stringify({ epoch, wasmBytes: bytes(), heapBytes: heapStats().heapSize, rss: process.memoryUsage.rss() }))
}

// Compare identical decisions in the same process. Alternate the order to
// reduce drift. Require the 30% saving in at least eight of nine pairs.
function checkProjection() {
  const full = () => callDecodedJson<{ action: string }>({ state }, wasm.turn_execution_pump_phase)
  const projected = () => turn.turnExecutionPumpPhase({ state })
  assert.deepEqual(projected(), full())
  function time(run: typeof full) {
    const start = performance.now()
    for (let i = 0; i < 200; i++) assert.equal(run().action, "observe")
    return performance.now() - start
  }
  time(full)
  time(projected)
  const ratios = Array.from({ length: 9 }, (_, i) => i % 2
    ? time(projected) / time(full)
    : 1 / (time(full) / time(projected)))
  console.log(JSON.stringify({ projectedToFull: ratios }))
  assert(ratios.filter(value => value <= 0.7).length >= 8, "pump projection missed its latency budget")
}
if (Bun.argv.includes("--check")) checkProjection()
