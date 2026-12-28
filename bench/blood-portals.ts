import { turnExecutionBackend as turn } from "../src/blood/api-turn-execution"
/** Compare the previous and current non-SSE Blood JSON decode portal. Run with `bun bench/blood-portals.ts`. */
import assert from "node:assert/strict"
import { response } from "../tests/fixtures/blood-response"
import { callDecodedJson, UNDEFINED_MARKER } from "../src/blood/stored-json"

const encoder = new TextEncoder()

// Representative high-volume portal result: nested rows and scalar fields, with
// no optional undefined values in the common case. This isolates JSON portal
// overhead from Wasm decision cost while still exercising the ABI scratch buffers.
const rows = Array.from({ length: 512 }, (_, index) => ({
  requestID: `request-${index}`,
  commit: `${index.toString(16).padStart(7, "0")}`,
  argv: ["bun", "test", `suite-${index % 8}`],
  status: index % 3 ? "completed" : "queued",
  comparison: index % 2 ? "matches" : "unknown",
  result: index % 3 ? { outcome: "passed", exitCode: 0, finishedAt: 1_735_000_000 } : null,
}))
const plain = { ok: true, error: "", checks: rows, metadata: { page: 1, total: rows.length } }
const withMarkers = { ...plain, checks: rows.map((row, index) => index % 16 ? row : { ...row, result: { [UNDEFINED_MARKER]: true } }) }

function run(label: string, json: string) {
  const invoke = response(json)
  const call = () => callDecodedJson<typeof plain>({ page: 1 }, invoke)
  assert.equal(call().checks.length, rows.length)
  measure(label, encoder.encode(json).length, call)
}

function measure(label: string, bytes: number, call: () => unknown) {
  const samples = []
  for (let round = 0; round < 10; round++) {
    const start = performance.now()
    for (let i = 0; i < 100; i++) call()
    if (round) samples.push((performance.now() - start) * 10)
  }
  console.log(JSON.stringify({ label, bytes, medianUs: samples.sort((a, b) => a - b)[4] }))
}

run("marker-free-large-result", JSON.stringify(plain))
run("sparse-undefined-markers", JSON.stringify(withMarkers))

const state = {
  lastReply: "previous", runStartedAt: 1, budgetReservation: { dispatched: true, date: "2026-12-28", reservationID: "r" },
  queue: Array.from({ length: 16 }, (_, id) => ({ id, text: "q".repeat(1024) })),
}
const observed = { reply: "next", settled: false, failurePresent: false, pending: null }
const now = 1_800_000_000_000
const end = { state, now, sessionID: "s" }
for (const [label, call] of [
  ["continuation", () => turn.turnExecutionPumpContinuation({ state, observed })],
  ["stream end", () => turn.turnExecutionStreamEndPlan(end)],
  ["stalled", () => turn.turnExecutionStalledSettlement({ state, now })],
] as const) measure(label, JSON.stringify(state).length, call)
