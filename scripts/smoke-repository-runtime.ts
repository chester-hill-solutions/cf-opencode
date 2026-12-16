import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { independentChecker } from "./repository-runtime/check"
import { launch, type Launch, type WireEvidence } from "./repository-runtime/session"

const scratch = await mkdtemp(join(tmpdir(), "repository-runtime-"))
const path = "/" + crypto.randomUUID()
let active: Awaited<ReturnType<typeof launch>> | undefined
let reviewer: Awaited<ReturnType<typeof independentChecker>> | undefined
async function continueActive(command: { reply?: string; finish?: string; sign?: WireEvidence }) {
  if (!active) throw new Error("Missing runtime")
  if (command.reply) return active.reply(command.reply)
  if (command.finish !== undefined) return active.finish(command.finish)
  if (!command.sign) throw new Error("Unexpected runtime command")
  const value = await active.sign(command.sign)
  await active.close()
  active = undefined
  return value
}

async function exchange(request: Request) {
  const command = await request.json() as { pin?: boolean; start?: Launch; reply?: string; finish?: string; sign?: WireEvidence }
  if (command.pin && !active && !reviewer) {
    reviewer = await independentChecker()
    return reviewer.pin
  }
  if (command.start && !active && reviewer) {
    const run = await mkdtemp(join(scratch, "case-"))
    active = await launch(run, command.start, reviewer)
    reviewer = undefined
    return active.next()
  }
  return continueActive(command)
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
  await rm(scratch, { force: true, recursive: true })
}
