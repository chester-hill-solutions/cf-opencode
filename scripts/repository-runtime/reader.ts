import { createInterface } from "node:readline"
import { createObjectiveControllerClient } from "./controller-client"
import { openRecovery } from "./continuity"
import type { Recovery } from "./continuity"
import { authenticatedObjectiveStoreResolver } from "./store-map"

// Fresh-process reader for the private recovery rehearsal. It receives only
// local controller configuration (the trusted store root plus the loopback
// endpoint and bearer token) and the verified Conversation identity plus
// repository binding. It resolves the opaque store ID through the
// authenticated controller service and never receives a store path.
const configuredRoot = process.env.OBJECTIVE_CONTROLLER_ROOT
const configuredEndpoint = process.env.OBJECTIVE_CONTROLLER_ENDPOINT
const configuredToken = process.env.OBJECTIVE_CONTROLLER_TOKEN
if (!configuredRoot || !configuredEndpoint || !configuredToken) {
  throw new Error("Missing objective controller configuration")
}
const controller = authenticatedObjectiveStoreResolver(
  configuredRoot,
  createObjectiveControllerClient({ endpoint: configuredEndpoint, token: configuredToken }),
)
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
