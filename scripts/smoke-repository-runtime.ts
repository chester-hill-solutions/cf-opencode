import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { independentChecker } from "./repository-runtime/check"
import { createObjectiveControllerClient } from "./repository-runtime/controller-client"
import { startObjectiveControllerService } from "./repository-runtime/controller-service"
import { openContinuity, type Recovery } from "./repository-runtime/continuity"
import { startObjectiveReaderProcess, type ObjectiveReaderProcess } from "./repository-runtime/reader-process"
import { launch, type Launch, type WireEvidence } from "./repository-runtime/session"
import { authenticatedObjectiveStoreResolver } from "./repository-runtime/store-map"

const scratch = await mkdtemp(join(tmpdir(), "repository-runtime-"))
const controller = join(scratch, "controller")
await mkdir(controller, { mode: 0o700 })
// Synthetic reference controller service, owned by this local host process.
// The local map integrity key stays in service configuration and never reaches the reader.
const controllerToken = randomBytes(32).toString("base64url")
const controllerIntegrityKey = randomBytes(32).toString("base64url")
const controllerService = await startObjectiveControllerService({
  controller, token: controllerToken, integrityKey: controllerIntegrityKey,
})
const controllerClient = createObjectiveControllerClient({ endpoint: controllerService.endpoint, token: controllerToken })
const controllerResolver = authenticatedObjectiveStoreResolver(controller, controllerClient)
const path = "/" + crypto.randomUUID()
let active: Awaited<ReturnType<typeof launch>> | undefined
let reviewer: Awaited<ReturnType<typeof independentChecker>> | undefined
let reader: ObjectiveReaderProcess | undefined
let run: string
let continuity: Awaited<ReturnType<typeof openContinuity>> | undefined

// The reader runs in its own process. It receives only local controller
// configuration and the verified Conversation identity plus repository
// binding; resolution goes through the authenticated controller client.
function startReader() {
  return startObjectiveReaderProcess({
    root: controller, endpoint: controllerService.endpoint, token: controllerToken,
  })
}

async function continueActive(command: { reply?: string; finish?: string; sign?: WireEvidence }) {
  if (!active) throw new Error("Missing runtime")
  if (command.reply) return active.reply(command.reply)
  if (command.finish !== undefined) return active.finish(command.finish)
  if (!command.sign) throw new Error("Unexpected runtime command")
  const value = await active.sign(command.sign)
  const selection = await continuity?.commit(command.sign.snapshot)
  await active.close()
  active = undefined
  return { ...value, selection }
}

async function start(input: Launch, checker: Awaited<ReturnType<typeof independentChecker>>) {
  await reader?.close()
  reader = undefined
  await continuity?.close()
  continuity = undefined
  run = await mkdtemp(join(scratch, "case-"))
  active = await launch(run, input, checker)
  const { mode, sessionID: _session, token: _token, ...plan } = input
  if (mode === "complete" || mode === "failed" || mode === "unknown") {
    continuity = await openContinuity(controllerResolver, run, plan, mode !== "unknown")
  }
  reviewer = undefined
  return active.next()
}

async function recoverStored(request: Recovery & { identity: unknown; binding: unknown }) {
  if (!reader) {
    const started = await startReader()
    try {
      await started.open(request.identity, request.binding)
      reader = started
    } catch (error) {
      await started.close()
      throw error
    }
  }
  const { snapshot, selection, patch } = request
  return reader.recover({ snapshot, selection, patch })
}

type ExchangeCommand = {
  pin?: boolean; start?: Launch; reply?: string; finish?: string; sign?: WireEvidence
  advance?: boolean; recover?: Recovery & { identity: unknown; binding: unknown }
  admit?: { identity: unknown; repository: unknown }
  resolve?: { identity: unknown; binding: unknown }
  replace?: { identity: unknown; binding: unknown; storeID: unknown; authorization: unknown }
  associations?: boolean
}

async function controllerCommand(command: ExchangeCommand) {
  if (command.admit) return { value: await controllerClient.admit(command.admit) }
  if (command.resolve) return { value: await controllerClient.resolve(command.resolve) }
  if (command.replace) return { value: await controllerClient.replace(command.replace) }
  if (command.associations) return { value: await controllerClient.associations() }
  return undefined
}

async function exchange(request: Request) {
  const command = await request.json() as ExchangeCommand
  if (active) return continueActive(command)
  const controller = await controllerCommand(command)
  if (controller) return controller.value
  if (continuity && command.advance) {
    const head = await continuity.advance()
    await continuity.close()
    continuity = undefined
    await rm(run, { recursive: true })
    return head
  }
  if (command.recover) return recoverStored(command.recover)
  if (command.pin && !reviewer) {
    reviewer = await independentChecker()
    return reviewer.pin
  }
  if (command.start && reviewer) return start(command.start, reviewer)
  throw new Error("Unexpected loopback command")
}

const server = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 120, maxRequestBodySize: 256 * 1024,
  async fetch(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== path) return new Response(null, { status: 404 })
    try { return Response.json(await exchange(request)) }
    catch { return new Response(null, { status: 500 }) }
  },
})
try {
  const node = Bun.which("node")
  if (!node) throw new Error("Node required")
  const child = Bun.spawn([node, "node_modules/vitest/vitest.mjs", "run", "--config", "vitest.repository.ts"], {
    stdin: "ignore", stdout: "inherit", stderr: "inherit", signal: AbortSignal.timeout(210_000),
    env: { PATH: process.env.PATH, HOME: scratch, CI: "1", NO_COLOR: "1", WRANGLER_SEND_METRICS: "false",
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false", REPOSITORY_LOOPBACK: "http://127.0.0.1:" + server.port + path },
  })
  if (await child.exited !== 0) throw new Error("Repository runtime rehearsal failed")
} finally {
  await server.stop(true)
  await controllerService.close()
  await active?.close()
  await continuity?.close()
  await reader?.close()
  await rm(scratch, { force: true, recursive: true })
}
