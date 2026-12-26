import { readFileSync, writeSync } from "node:fs"
import { openAuthority, verifyFixture, type Entry } from "./authority"
import { openProjection, rebuild } from "./projection"

const root = process.cwd()
const [, , stage, id, profile] = process.argv
const directorySync = profile === "--directory-sync"
verifyFixture(root)
if (!process.env.JOURNAL_MARKER || readFileSync("marker", "utf8") !== process.env.JOURNAL_MARKER) process.exit(2)
if (!["before-commit", "before-directory-sync", "after-commit", "after-ack", "mid-projection"].includes(stage)) process.exit(2)
if (stage === "before-directory-sync" && !directorySync) process.exit(2)

function stop(ack?: Entry): never {
  writeSync(1, JSON.stringify({ stage, ack }) + "\n")
  // The external test observer kills the process after reading this barrier.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000)
  process.exit(3)
}

const authority = await openAuthority(root, {
  directorySync,
  beforeDirectorySync: stage === "before-directory-sync" ? stop : undefined,
})
if (stage === "mid-projection") {
  const projection = await openProjection(root)
  await rebuild(projection, await authority.events(), () => stop())
  process.exit(4)
}
const result = await authority.reserve("op-" + id, "reserve-" + id, stage === "before-commit" ? stop : undefined)
if (stage === "before-commit") process.exit(4)
stop(stage === "after-ack" ? result : undefined)
