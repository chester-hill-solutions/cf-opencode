import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { executeObjective } from "../integrations/harness/objective-execution"

export async function runObjectiveExecution(signal?: AbortSignal) {
  // Stop work before the 160s Worker timeout to leave room for its
  // cancellation receipts. The 195s child deadline is a last resort.
  const timeout = AbortSignal.timeout(120_000)
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
  stop.throwIfAborted()
  const scratch = await mkdtemp(join(tmpdir(), "aboiteau-execution-"))
  try { return await executeObjective(scratch, stop) }
  finally { await rm(scratch, { recursive: true, force: true }) }
}

if (import.meta.main) {
  const controller = new AbortController()
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => controller.abort())
  try {
    if (process.argv.length !== 2) throw new Error("This fixture has no arguments.")
    const receipt = await runObjectiveExecution(controller.signal)
    process.stdout.write(JSON.stringify(receipt, null, 2) + "\n")
  } catch {
    process.stderr.write("The local OpenCode rehearsal could not be verified. Do not replay an uncertain turn.\n")
    process.exitCode = 1
  }
}
