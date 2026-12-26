// The only writer in the drill. The observing parent waits for process exit.
import { readFileSync } from "node:fs"
import { verifyFixture } from "../journal/authority"
import { openController, provisionController } from "../journal/controller"

const root = process.cwd()
verifyFixture(root)
const phase = process.argv[2]
if (!process.env.RESTORE_MARKER || process.env.RESTORE_MARKER !== readFileSync("marker", "utf8")) process.exit(2)
if (phase !== "initial" && phase !== "later") process.exit(2)

if (phase === "initial") await provisionController(root)
const writer = await openController(root)
try {
  for (const id of phase === "initial" ? [1, 2] : [3]) {
    const ack = await writer.reserve(writer.generation, "op-" + id, "reserve-" + id)
    console.log(JSON.stringify(ack))
  }
} finally {
  await writer.close()
}
