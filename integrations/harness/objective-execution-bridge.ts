import { join } from "node:path"
import { verifiedWitness, type Witness } from "./objective-proof"
import { readEvidence } from "./objective-witness"
import type { ObjectiveDeliveryReceipt } from "../../src/objective-context-message"

export interface ExecutionHandoff {
  witness: Witness
  delivery: { text: string; receipt: ObjectiveDeliveryReceipt }
}

type Dispatch<T> = (input: ExecutionHandoff, signal: AbortSignal) => Promise<T>

async function runFixture(scratch: string, address: string) {
  const output = join(scratch, "lifecycle.json")
  const executable = Bun.which("node")
  if (!executable) throw new Error("Node.js is required for the local Worker")
  const child = Bun.spawn([
    executable, "node_modules/vitest/vitest.mjs", "run", "--config", "vitest.objective.ts",
    "--reporter=json", "--outputFile=" + output,
  ], {
    // A user cancellation stops the runtime, then the Worker clears the
    // original queue in its finally block before this fallback deadline.
    cwd: join(import.meta.dir, "../.."), stdin: "ignore", stdout: "ignore", stderr: "ignore",
    signal: AbortSignal.timeout(195_000),
    env: { PATH: process.env.PATH, HOME: scratch, CI: "1", WRANGLER_SEND_METRICS: "false",
      CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false", OBJECTIVE_LOOPBACK: address },
  })
  if (await child.exited !== 0) throw new Error("The active admission, delivery acknowledgement or final cleanup failed")
  return readEvidence(output)
}

/** One ephemeral callback. Credentials, harness prompts, paths and model
 * outputs do not pass through this listener. The local Worker keeps both
 * original assignments queued until this operation returns or fails. */
export function activeHandoff<T>(signal: AbortSignal, dispatch: Dispatch<T>) {
  signal.throwIfAborted()
  const token = "/" + crypto.randomUUID()
  const controller = new AbortController()
  const active = AbortSignal.any([signal, controller.signal])
  let pending: Promise<{ witness: Witness; value: T }> | undefined
  let failure: Error | undefined
  async function handle(request: Request) {
    const raw = await request.json() as ExecutionHandoff
    const witness = await verifiedWitness(raw.witness)
    active.throwIfAborted()
    const value = await dispatch({ witness, delivery: raw.delivery }, active)
    active.throwIfAborted()
    return { witness, value }
  }
  return {
    token,
    async fetch(request: Request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== token) return new Response(null, { status: 404 })
      if (pending) return new Response(null, { status: 409 })
      if (active.aborted || request.signal.aborted) return new Response(null, { status: 410 })
      request.signal.addEventListener("abort", () => controller.abort(), { once: true })
      pending = handle(request)
      try {
        const { witness } = await pending
        active.throwIfAborted()
        return new Response(witness.coordination.message.digest)
      } catch (error) {
        failure = error instanceof Error ? error : new Error("Local execution failed")
        return new Response(null, { status: 422 })
      }
    },
    async result(final: Witness) {
      signal.throwIfAborted()
      if (!pending) throw new Error("No active handoff")
      const { witness, value } = await pending
      active.throwIfAborted()
      if (JSON.stringify(witness) !== JSON.stringify(final)) throw new Error("The active assignment changed")
      return value
    },
    error: () => failure,
    async close() {
      controller.abort()
      await pending?.catch(() => undefined)
    },
  }
}

export async function withActiveAssignments<T>(scratch: string, signal: AbortSignal, dispatch: Dispatch<T>) {
  const handoff = activeHandoff(signal, dispatch)
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, maxRequestBodySize: 24 * 1024, idleTimeout: 180, fetch: handoff.fetch,
  })
  try {
    const final = await runFixture(scratch, "http://127.0.0.1:" + server.port + handoff.token)
    return await handoff.result(final)
  } catch (error) {
    throw handoff.error() ?? error
  } finally {
    await Promise.all([server.stop(true), handoff.close()])
  }
}
