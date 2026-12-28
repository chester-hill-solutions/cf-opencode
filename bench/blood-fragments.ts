/** Run unchanged on both revisions. All input is synthetic. */
import assert from "node:assert/strict"
import { createSseParser } from "../src/sse"

function measure(label: string, chunks: string[], frames: number, rounds: number) {
  let delivered = 0
  const parse = createSseParser(() => { delivered++ })
  const timings: number[] = []
  for (let batch = 0; batch < 10; batch++) {
    const start = performance.now()
    for (let round = 0; round < rounds; round++) {
      for (const chunk of chunks) parse(chunk)
      parse.flush()
    }
    if (batch) timings.push((performance.now() - start) * 1000 / rounds)
  }
  assert.equal(delivered, 10 * rounds * frames)
  console.log(JSON.stringify({ label, medianUs: timings.sort((a, b) => a - b)[4], chunks: chunks.length, frames }))
}

const frame = "id: 1\r\nevent: assistant\r\ndata: café 🦀 東京\r\n\r\n"
measure("one scalar per chunk", Array.from(frame), 1, 200)
measure("256 frames together", [frame.repeat(256)], 256, 20)
for (const n of [256, 1024, 4096]) {
  measure(`unfinished ${n}`, ["data: ", ...Array<string>(n).fill("x"), "\r", "\n", "\r", "\n"], 1, 2)
}
