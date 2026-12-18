import { createInterface } from "node:readline"
import { openRecovery } from "./continuity"
import type { Recovery } from "./continuity"

// Fresh-process reader for the private recovery rehearsal. It receives only
// the controller root (its own configuration) and the verified Conversation
// identity plus repository binding. It never receives a store path.
const configuredController = process.env.OBJECTIVE_CONTROLLER_ROOT
if (!configuredController) throw new Error("Missing objective controller root")
const controller: string = configuredController
let reader: Awaited<ReturnType<typeof openRecovery>> | undefined

function reply(id: unknown, value: unknown) {
  process.stdout.write(JSON.stringify({ id, ok: true, value }) + "\n")
}
function refuse(id: unknown, error: unknown) {
  process.stdout.write(JSON.stringify({ id, ok: false, error: error instanceof Error ? error.message : String(error) }) + "\n")
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
let closed = false
async function handle(line: string) {
  let id: unknown
  try {
    if (closed) throw new Error("Objective reader is closed")
    const message = JSON.parse(line) as { id?: unknown; op?: unknown; identity?: unknown; binding?: unknown; recovery?: unknown }
    id = message.id
    if (message.op === "open") {
      if (reader) throw new Error("Objective reader already open")
      reader = await openRecovery(controller, message.identity, message.binding)
      reply(id, { pid: process.pid })
    } else if (message.op === "recover") {
      if (!reader) throw new Error("Objective reader is not open")
      reply(id, await reader.recover(message.recovery as Recovery))
    } else if (message.op === "close") {
      await reader?.close()
      reader = undefined
      reply(id, { closed: true })
      closed = true
      lines.close()
    } else throw new Error("Unexpected objective reader command")
  } catch (error) { refuse(id, error) }
}
// Serialize pipelined commands so replies preserve order and close is final.
let queue = Promise.resolve()
lines.on("line", line => { queue = queue.then(() => handle(line)) })
