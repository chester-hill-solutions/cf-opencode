import assert from "node:assert/strict"
import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { fixture, recover, request, run } from "./driver"

const operations = 10
const round = (ms: number) => Math.round(ms * 100) / 100

function measure(fillerMiB: number) {
  return fixture(async root => {
    const { code, events } = await run(root, "commit", 1, { count: operations })
    assert.equal(code, 0)
    assert.equal(events.length, operations)
    const samples = events.map((event, i) => {
      assert(event.kind === "ack")
      const { row, generation, replayed, ms, bytes } = event.data
      assert.deepEqual(row, request(i + 1))
      assert.equal(generation, i + 1)
      assert.equal(replayed, false)
      assert(Number.isFinite(ms) && ms > 0 && bytes > 0)
      return { ms, bytes }
    })
    const files = readdirSync(root).filter(name => name !== "marker")
    const retainedBytes = files.reduce((n, name) => n + statSync(join(root, name)).size, 0)
    const restartMs = await recover(root, operations)
    const times = samples.map(sample => sample.ms)
    const sorted = [...times].sort((a, b) => a - b)
    const lo = sorted[4]
    const hi = sorted[5]
    assert(lo !== undefined && hi !== undefined)
    return {
      fillerMiB, operations, ackMs: times.map(round), medianMs: round((lo + hi) / 2),
      maxMs: round(Math.max(...times)), totalMs: round(times.reduce((n, ms) => n + ms, 0)),
      snapshotBytes: samples.map(sample => sample.bytes), retainedBytes, restartMs: round(restartMs),
    }
  }, fillerMiB)
}

if (import.meta.main) {
  const trials = [await measure(0), await measure(4)]
  console.log(JSON.stringify({ bun: Bun.version, arch: process.arch, trials }, null, 2))
}
