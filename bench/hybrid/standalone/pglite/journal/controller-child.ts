import { existsSync, readFileSync, writeSync } from "node:fs"
import { verifyFixture } from "./authority"
import { openController, provisionController } from "./controller"

const root = process.cwd()
const stage = process.argv[2]
verifyFixture(root)
if (!process.env.JOURNAL_MARKER || readFileSync("marker", "utf8") !== process.env.JOURNAL_MARKER) process.exit(2)

function emit(value: unknown) {
  writeSync(1, JSON.stringify(value) + "\n")
}

function pause(value: unknown): never {
  emit(value)
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000)
  process.exit(3)
}

async function run() {
  if (stage === "race") {
    emit({ ready: true })
    const deadline = performance.now() + 10_000
    while (!existsSync("go")) {
      if (performance.now() >= deadline) process.exit(2)
      await Bun.sleep(1)
    }
  }
  if (stage === "provision") return provisionController(root)
  if (!["race", "contend", "before-commit", "before-sync", "after-sync", "after-ack"].includes(stage)) process.exit(2)

  let barriers = 0
  const owner = await openController(root, {
    beforeDirectorySync() {
      barriers++
      if (stage === "before-sync") pause({ stage, generation, barriers })
    },
  })
  const { generation } = owner
  if (stage === "race") pause({ stage, generation })
  if (stage === "contend") {
    await owner.reserve(generation, "op-2", "reserve-2")
    return owner.close()
  }
  const result = await owner.reserve(generation, "op-1", "reserve-1", () => {
    if (stage === "before-commit") pause({ stage, generation, barriers })
  })
  // Returning from reserve crosses the sync barrier. Only the last cut
  // transmits the receipt to the external observer.
  pause({ stage, generation, barriers, ack: stage === "after-ack" ? result : undefined })
}

try {
  await run()
} catch (error) {
  if (!(error instanceof Error && /busy/i.test(error.message))) throw error
  emit({ busy: true })
  process.exit(1)
}
