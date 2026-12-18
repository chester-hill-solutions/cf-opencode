import { randomBytes } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { independentChecker } from "./repository-runtime/check"
import { createObjectiveControllerClient } from "./repository-runtime/controller-client"
import { startObjectiveControllerService } from "./repository-runtime/controller-service"
import { openContinuity, type Recovery } from "./repository-runtime/continuity"
import { launch, type Launch, type WireEvidence } from "./repository-runtime/session"

const scratch = await mkdtemp(join(tmpdir(), "repository-runtime-"))
const controller = join(scratch, "controller")
await mkdir(controller, { mode: 0o700 })
// Synthetic reference controller service, owned by this local host process.
const controllerToken = randomBytes(32).toString("base64url")
const controllerService = await startObjectiveControllerService({ controller, token: controllerToken })
const controllerClient = createObjectiveControllerClient({ endpoint: controllerService.endpoint, token: controllerToken })
const path = "/" + crypto.randomUUID()
let active: Awaited<ReturnType<typeof launch>> | undefined
let reviewer: Awaited<ReturnType<typeof independentChecker>> | undefined
let reader: Awaited<ReturnType<typeof startReader>> | undefined
let run: string
let continuity: Awaited<ReturnType<typeof openContinuity>> | undefined

type ReaderRequest =
  | { op: "open"; identity: unknown; binding: unknown }
  | { op: "recover"; recovery: Recovery }
  | { op: "close" }

// The reader runs in its own process. It receives only the controller root
// (its own configuration) and the verified Conversation identity plus
// repository binding from the controller, never a store path or launch plan.
async function startReader() {
  const script = join(import.meta.dir, "repository-runtime", "reader.ts")
  const child = Bun.spawn([process.execPath, "run", script], {
    stdin: "pipe", stdout: "pipe", stderr: "inherit",
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? tmpdir(), OBJECTIVE_CONTROLLER_ROOT: controller },
  })
  const stream = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buffered = ""
  let nextID = 0
  async function readLine() {
    for (;;) {
      const index = buffered.indexOf("\n")
      if (index >= 0) {
        const line = buffered.slice(0, index)
        buffered = buffered.slice(index + 1)
        return line
      }
      const chunk = await stream.read()
      if (chunk.done) throw new Error("Objective reader exited")
      buffered += decoder.decode(chunk.value, { stream: true })
    }
  }
  async function send(request: ReaderRequest) {
    const id = ++nextID
    child.stdin.write(JSON.stringify({ ...request, id }) + "\n")
    await child.stdin.flush()
    const reply = JSON.parse(await readLine()) as { id: number; ok: boolean; value?: unknown; error?: string }
    if (reply.id !== id) throw new Error("Objective reader reply mismatch")
    if (!reply.ok) throw new Error(reply.error ?? "Objective reader refused")
    return reply.value
  }
  return {
    async open(identity: unknown, binding: unknown) {
      const opened = await send({ op: "open", identity, binding }) as { pid?: number } | undefined
      if (!opened?.pid || opened.pid === process.pid) throw new Error("Objective reader is not a fresh process")
    },
    recover: (recovery: Recovery) => send({ op: "recover", recovery }),
    async close() {
      try { await send({ op: "close" }) } catch { /* already closed */ }
      try { await stream.cancel() } catch { /* closed */ }
      try { child.kill() } catch { /* exited */ }
      try { await child.exited } catch { /* exited */ }
    },
  }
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
    continuity = await openContinuity(controller, run, plan, mode !== "unknown")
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
