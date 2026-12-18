import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { independentChecker } from "./repository-runtime/check"
import { openContinuity, openRecovery, type Recovery } from "./repository-runtime/continuity"
import { launch, type Launch, type WireEvidence } from "./repository-runtime/session"

const scratch = await mkdtemp(join(tmpdir(), "repository-runtime-"))
const path = "/" + crypto.randomUUID()
let active: Awaited<ReturnType<typeof launch>> | undefined
let reviewer: Awaited<ReturnType<typeof independentChecker>> | undefined
let reader: Awaited<ReturnType<typeof openRecovery>> | undefined
let run: string
let root: string
let continuity: Awaited<ReturnType<typeof openContinuity>> | undefined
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
  await continuity?.close()
  continuity = undefined
  await reader?.close()
  reader = undefined
  run = await mkdtemp(join(scratch, "case-"))
  active = await launch(run, input, checker)
  const { mode, sessionID: _session, token: _token, ...plan } = input
  if (mode === "complete" || mode === "failed" || mode === "unknown") {
    root = await mkdtemp(join(scratch, "stow-"))
    continuity = await openContinuity(run, root, plan, mode !== "unknown")
  }
  reviewer = undefined
  return active.next()
}

async function exchange(request: Request) {
  const command = await request.json() as {
    pin?: boolean; start?: Launch; reply?: string; finish?: string; sign?: WireEvidence
    advance?: boolean; recover?: Recovery
  }
  if (active) return continueActive(command)
  if (continuity && command.advance) {
    const head = await continuity.advance()
    await continuity.close()
    continuity = undefined
    await rm(run, { recursive: true })
    reader = await openRecovery(root)
    return head
  }
  if (reader && command.recover) return reader.recover(command.recover)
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
  await active?.close()
  await continuity?.close()
  await reader?.close()
  await rm(scratch, { force: true, recursive: true })
}
